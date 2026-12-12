"""Experimental FST classifiers trained on prevalidated, labeled video windows."""

from copy import deepcopy

import numpy as np

from fst_review_data import BEHAVIORS


def split_inputs(labels, windows, input_size):
    values = np.asarray(windows, dtype=np.float32)
    target = np.asarray(labels)
    if (values.ndim != 3 or values.shape[2] != input_size or values.shape[1] < 2 or not np.isfinite(values).all()
            or target.shape != (len(values),) or not np.issubdtype(target.dtype, np.integer)
            or set(target) != set(range(len(BEHAVIORS)))):
        raise ValueError("The partition must contain valid windows for each behavioral class")
    return values, target.astype(np.int64)


def motion_summaries(windows):
    values = np.asarray(windows, dtype=np.float32)
    return np.concatenate((values.mean(axis=1), values.std(axis=1), values.min(axis=1), values.max(axis=1)), axis=1)


def train_motion_forest(training, seed):
    from sklearn.ensemble import RandomForestClassifier

    windows, labels = split_inputs(training[1], training[0], training[0].shape[-1])
    model = RandomForestClassifier(n_estimators=200, min_samples_leaf=3, class_weight="balanced_subsample",
                                   n_jobs=1, random_state=seed)
    return model.fit(motion_summaries(windows), labels)


def temporal_network(input_size):
    from torch import nn

    blocks = [nn.Conv1d(input_size, 96, kernel_size=1), nn.GELU()]
    for dilation in (1, 2, 4):
        blocks += [nn.Conv1d(96, 96, kernel_size=3, padding=dilation, dilation=dilation), nn.GELU(), nn.Dropout(.15)]
    return nn.Sequential(*blocks, nn.AdaptiveAvgPool1d(1), nn.Flatten(1), nn.Linear(96, len(BEHAVIORS)))


def train_visual_tcn(training, validation, seed, epochs):
    import torch
    from torch import nn
    from torch.utils.data import DataLoader, TensorDataset

    in_features = training[0].shape[-1]
    x_train, y_train = split_inputs(training[1], training[0], in_features)
    x_val, y_val = split_inputs(validation[1], validation[0], in_features)
    if epochs < 1 or x_val.shape[1] != x_train.shape[1]:
        raise ValueError("Training and validation require the same window size and at least one epoch")
    torch.manual_seed(seed)
    torch.set_num_threads(2)
    generator = torch.Generator().manual_seed(seed)
    train_mean = x_train.mean(axis=(0, 1))
    train_scale = np.maximum(x_train.std(axis=(0, 1)), .00001)

    def dataset(values, target):
        standardized = torch.from_numpy((values-train_mean)/train_scale).transpose(1, 2)
        return TensorDataset(standardized, torch.from_numpy(target))

    loader = DataLoader(dataset(x_train, y_train), batch_size=32, shuffle=True, generator=generator)
    validation_loader = DataLoader(dataset(x_val, y_val), batch_size=32)
    learner = temporal_network(in_features)
    optimizer = torch.optim.AdamW(learner.parameters(), lr=.001)
    weights = len(y_train)/(len(BEHAVIORS)*np.bincount(y_train))
    training_loss = nn.CrossEntropyLoss(weight=torch.tensor(weights, dtype=torch.float32))
    val_loss = nn.CrossEntropyLoss(reduction="sum")
    best_loss, best_parameters, history = float("inf"), None, []
    for epoch in range(epochs):
        learner.train()
        for inputs, labels in loader:
            optimizer.zero_grad()
            loss = training_loss(learner(inputs), labels)
            loss.backward()
            optimizer.step()
        learner.eval()
        with torch.inference_mode():
            loss = sum(val_loss(learner(inputs), labels).item() for inputs, labels in validation_loader)/len(y_val)
        history.append(dict(epoch=epoch+1, validationCrossEntropy=loss))
        if loss < best_loss:
            best_loss, best_parameters = loss, deepcopy(learner.state_dict())
    if best_parameters is None:
        raise ValueError("The temporal classifier did not produce finite validation results")
    learner.load_state_dict(best_parameters)
    return learner, train_mean, train_scale, history


def predict_visual_tcn(model, mean, scale, windows):
    import torch

    model.eval()
    values = torch.from_numpy((np.asarray(windows, dtype=np.float32)-mean)/scale).transpose(1, 2)
    with torch.inference_mode():
        return torch.cat([model(batch).softmax(-1) for batch in values.split(32)]).numpy()
