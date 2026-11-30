"""Optional OFT research trainer and runner for a native DLC crop contract."""

import argparse
import json
import math
from pathlib import Path
import random
from time import perf_counter

import cv2 as cv
import numpy as np
import torch
from torch import nn
from torch.nn import functional as F

from compare_oft_anatomy import POINTS, digest
from evaluate_oft_pose import read_approved, write_csv
from hybrid.pose_refinement import point_usable


MODELS = ("cnn5", "orientation-ab", "hrnet")
ENDPOINTS = (POINTS.index("head_midpoint"), POINTS.index("tail_base"))
SIZE = 256


def encoder(inputs):
    layers = []
    for channels, stride in ((12,2), (24,2), (32,1), (32,1)):
        layers.extend((nn.Conv2d(inputs,channels,3,stride,padding=1,bias=False),
                       nn.BatchNorm2d(channels), nn.ReLU()))
        inputs = channels
    return nn.Sequential(*layers)


class CNN5(nn.Module):
    def __init__(self):
        super().__init__()
        self.features = encoder(3)
        self.heatmaps = nn.Conv2d(32,len(POINTS),1)

    def forward(self, image):
        return self.heatmaps(self.features(image))


class OrientationAB(nn.Module):
    def __init__(self):
        super().__init__()
        self.features = encoder(5)
        self.readout = nn.Sequential(nn.AdaptiveAvgPool2d(4), nn.Flatten(), nn.Linear(32*16,32), nn.ReLU(), nn.Linear(32,6))

    def forward(self, image, anchors):
        grid = torch.arange(SIZE, device=image.device, dtype=image.dtype)
        ax, ay = anchors.unbind(-1)
        masks = torch.exp(-((grid[None,None,None,:]-ax[:,:,None,None])**2
                            +(grid[None,None,:,None]-ay[:,:,None,None])**2)/(2*8**2))
        outputs = self.readout(self.features(torch.cat((image,masks),dim=1)))
        return outputs[:,:2], anchors + outputs[:,2:].reshape(-1,2,2).tanh() * (SIZE/4)


class NativeCrop:
    def __init__(self, config):
        from deeplabcut.pose_estimation_pytorch.data.preprocessor import build_top_down_preprocessor
        from deeplabcut.pose_estimation_pytorch.data.transforms import build_transforms
        data = config["data"]
        crop = data["inference"].get("top_down_crop") or {}
        size = crop.get("width",SIZE), crop.get("height",SIZE)
        if size != (SIZE,SIZE) or data["colormode"] != "RGB":
            raise ValueError("O contrato deste experimento requer RGB e entrada de 256 × 256")
        self.prepare = build_top_down_preprocessor("RGB",build_transforms(data["inference"]),size,
                                                 crop.get("margin",0), crop.get("crop_with_context",True))

    def __call__(self, bgr, box):
        rgb = cv.cvtColor(bgr,cv.COLOR_BGR2RGB)
        tensors, context = self.prepare(rgb,{"bboxes":np.array([box],dtype=np.float32)})
        return tensors[0], np.array(context["offsets"][0]), np.array(context["scales"][0])


def development_labels(manifest, reference, targets, annotator):
    labels = read_approved(reference, manifest["videoSha256"], targets, manifest["dimensions"], annotator)
    if not labels:
        raise ValueError("Nenhuma anotação humana aprovada coincide com os quadros")
    return labels


class Dataset(torch.utils.data.Dataset):
    def __init__(self, manifest_path, manifest, crop, frames, labels):
        self.root = manifest_path.parent
        self.manifest = manifest
        self.frames = frames
        self.labels = labels
        self.crop = crop
        for row in self.frames:
            if digest(self.root/row["image"]) != row["imageSha256"]:
                raise ValueError("O PNG diverge do manifesto")

    def __len__(self):
        return len(self.frames)

    def __getitem__(self, i):
        row = self.frames[i]
        image = cv.imread(str(self.root/row["image"]),cv.IMREAD_COLOR)
        if image is None or image.shape[1::-1] != tuple(self.manifest["dimensions"]):
            raise ValueError("Imagem sem o tamanho nativo esperado")
        tensor, offset, scale = self.crop(image,row["cropBox"])
        points = torch.zeros(len(POINTS),2)
        visible = torch.zeros(len(POINTS),dtype=torch.bool)
        for idx, name in enumerate(POINTS):
            annotation = self.labels.get((row["frameIndex"],name))
            if annotation is not None and annotation[0] == "visible":
                position = (annotation[1]-offset)/scale
                if np.all((0 <= position)&(position < SIZE)):
                    points[idx] = torch.tensor(position)
                    visible[idx] = True
        axis = row.get("axisPx")
        anchors = (np.array(axis)-offset)/scale if axis is not None else np.zeros((2,2))
        axis_ok = bool(axis is not None and math.dist(*axis)>=12 and np.all((0 <= anchors)&(anchors<SIZE)))
        return tensor, points, visible, torch.tensor(anchors,dtype=torch.float32), axis_ok, offset, scale


def build_model(kind, config, initial):
    if kind == "cnn5":
        return CNN5(), tuple(range(len(POINTS)))
    if kind == "orientation-ab":
        return OrientationAB(), ENDPOINTS
    from deeplabcut.pose_estimation_pytorch.models import PoseModel
    if not initial or digest(initial) != "d81c8f18ba0729263168b96eab3e09b6bc3d0ee194b131fb381d2526266ff215":
        raise ValueError("A inicialização HRNet requer o snapshot Wistar verificado")
    model = PoseModel.build(config["model"])
    model.load_state_dict(torch.load(initial,map_location="cpu",weights_only=True)["model"],strict=True)
    model.requires_grad_(False)
    model.heads["bodypart"].requires_grad_(True)
    names = list(config["metadata"]["bodyparts"])
    return model, tuple(names.index(p) for p in POINTS)


def ab_targets(points, visible, anchors, axis_ok):
    target = points[:,list(ENDPOINTS)]
    assign_a = (target - anchors).norm(dim=-1).sum(dim=-1)
    assign_b = (target.flip(1) - anchors).norm(dim=-1).sum(dim=-1)
    separation = (target[:,0]-target[:,1]).norm(dim=-1)
    direction = (assign_b < assign_a).long()
    ordered = torch.where(direction[:,None,None].bool(),target.flip(1),target)
    usable = axis_ok & visible[:,list(ENDPOINTS)].all(dim=1) & (separation>=4) & ((assign_b-assign_a).abs()>.10*separation)
    return direction, ordered, usable


def compute_loss(kind, model, columns, images, points, visible, anchors, axis_ok):
    if kind == "orientation-ab":
        direction, ordered, usable = ab_targets(points,visible,anchors,axis_ok)
        if not usable.any():
            return None
        logits, refined = model(images[usable],anchors[usable])
        known_offset = ((ordered-anchors).abs()<=SIZE/4).all(dim=-1)[usable]
        loss = F.cross_entropy(logits,direction[usable])
        if known_offset.any():
            loss = loss+F.smooth_l1_loss(refined[known_offset]/SIZE,ordered[usable][known_offset]/SIZE,beta=.02)
        return loss
    if not visible.any():
        return None
    if kind == "hrnet":
        maps = model(images)["bodypart"]["heatmap"][:,list(columns)]
        stride = model.get_stride("bodypart")
        sigma = model.heads["bodypart"].target_generator.std
    else:
        maps = model(images).sigmoid()
        stride = SIZE/maps.shape[-1]
        sigma = 1.5*stride
    x, y = points.unbind(-1)
    gx = (torch.arange(maps.shape[-1],device=maps.device)+.5)*stride
    gy = (torch.arange(maps.shape[-2],device=maps.device)+.5)*stride
    truth = torch.exp(-((gx[None,None,None,:]-x[:,:,None,None])**2+(gy[None,None,:,None]-y[:,:,None,None])**2)/(2*sigma**2))
    weights = 1+15*truth[visible]
    return ((maps[visible]-truth[visible]).square()*weights).mean()


def predict(kind, model, columns, images, anchors, axis_ok):
    if kind == "orientation-ab":
        logits, refined = model(images,anchors)
        scores, direction = logits.softmax(-1).max(-1)
        refined = torch.where(direction[:,None,None].bool(),refined.flip(1),refined)
        values = torch.cat((refined,scores[:,None,None].expand(-1,2,1)),dim=-1)
        return torch.where(axis_ok[:,None,None],values,torch.nan), direction, scores
    if kind == "hrnet":
        result = model.get_predictions(model(images))["bodypart"]["poses"]
        return result.reshape(images.size(0),-1,3)[:,list(columns)], None, None
    maps = model(images).sigmoid()
    scores, indices = maps.flatten(2).max(-1)
    stride = SIZE/maps.size(-1)
    return torch.stack(((indices%maps.size(-1)+.5)*stride,(indices//maps.size(-1)+.5)*stride,scores),dim=-1), None, None


def fit(args, model, columns, loader, provenance):
    model.train(args.model!="hrnet")
    optim = torch.optim.Adam((p for p in model.parameters() if p.requires_grad),lr=args.lr)
    history = []
    for _ in range(args.epochs):
        losses = []
        for batch in loader:
            loss = compute_loss(args.model,model,columns,*(value.to(args.device) for value in batch[:5]))
            if loss is None:
                continue
            optim.zero_grad()
            loss.backward()
            optim.step()
            losses.append(loss.item())
        if not losses:
            raise ValueError("Sem alvos elegíveis para o treinamento deste modelo")
        history.append(dict(steps=len(losses),mean_train_loss=float(np.mean(losses))))
    args.output.mkdir(parents=True)
    output_checkpoint = args.output/"model.pt"
    torch.save({"model":model.cpu().state_dict(),"provenance":provenance},output_checkpoint)
    return dict(training=history, trainedCheckpointSha256=digest(output_checkpoint),
                interpretation="Treino somente. A perda não mede generalização.")


@torch.inference_mode()
def infer(args, model, columns, loader, dataset, manifest):
    model.eval()
    if args.device=="cuda":
        torch.cuda.reset_peak_memory_stats()
    times, raw, pose, crops, orientation = [], [], [], [], []
    for start, batch in enumerate(loader):
        images, _, _, anchors, axis_ok, offsets, scales = batch
        inputs = [x.to(args.device) for x in (images,anchors,axis_ok)]
        if args.device=="cuda":
            torch.cuda.synchronize()
        began = perf_counter()
        output, directions, orientation_scores = predict(args.model,model,columns,*inputs)
        if args.device=="cuda":
            torch.cuda.synchronize()
        times.append(perf_counter()-began)
        for j, predicted in enumerate(output.cpu().numpy()):
            row = dataset.frames[start*args.batch_size+j]
            info = dict(frame_index=row["frameIndex"],timestamp_sec=row["timestampSec"])
            box = row["cropBox"]
            crops.append(dict(info,**dict(zip(("input_x","input_y","input_w","input_h"),box))))
            if directions is not None:
                axis = row.get("axisPx")
                score = float(orientation_scores[j]) if axis_ok[j] else None
                orientation.append(dict(info,anchor_a_x=axis[0][0] if axis else None,
                    anchor_a_y=axis[0][1] if axis else None,anchor_b_x=axis[1][0] if axis else None,
                    anchor_b_y=axis[1][1] if axis else None,raw_winner="AB"[int(directions[j])] if axis_ok[j] else None,
                    raw_score=score,state="refined" if score is not None and score>=args.threshold else "unknown"))
            detected = dict(zip(("x","y","w","h"),box),observed=True)
            net = dict(zip([POINTS[k] for k in ENDPOINTS] if args.model=="orientation-ab" else POINTS,predicted))
            for p in POINTS:
                result = net.get(p)
                xyz = (None,None,None) if result is None or not np.isfinite(result).all() else (
                    *map(float,result[:2]*scales[j].numpy()+offsets[j].numpy()), float(result[2]))
                status = "refined" if args.model=="orientation-ab" or (args.model=="hrnet" and args.checkpoint) else "model_prediction"
                accepted = xyz[0] is not None and point_usable(xyz,detected,*manifest["dimensions"],args.threshold)
                coords = dict(x_px=xyz[0],y_px=xyz[1],score=xyz[2])
                raw.append(dict(info,keypoint=p,**coords,accepted=bool(accepted)))
                pose.append(dict(info,keypoint=p,state=status if accepted else "unknown",
                                 x_px=xyz[0] if accepted else None,y_px=xyz[1] if accepted else None,
                                 score=xyz[2] if accepted else None))
    args.output.mkdir(parents=True)
    for name, rows in (("candidates.csv",raw),("pose.csv",pose),("crops.csv",crops),("orientation.csv",orientation)):
        if not rows:
            continue
        write_csv(args.output/name,rows,list(rows[0]))
    return dict(videoSha256=manifest["videoSha256"],dimensions=manifest["dimensions"],frames=len(dataset),
                forwardSeconds=sum(times),trialKind=manifest["partition"],confidenceThreshold=args.threshold,
                peakGpuAllocatedBytes=torch.cuda.max_memory_allocated() if args.device=="cuda" else None)


def main():
    from deeplabcut.pose_estimation_pytorch.config import PoseConfig
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("command",choices=("fit","predict"))
    cli.add_argument("--model",choices=MODELS,required=True)
    for name in ("manifest","config","initial","checkpoint","reference","output"):
        cli.add_argument(f"--{name}",type=Path,required=name in {"manifest","config","output"})
    cli.add_argument("--annotator")
    cli.add_argument("--device",choices=("cpu","cuda"),default="cpu")
    cli.add_argument("--epochs",type=int,default=5)
    cli.add_argument("--seed",type=int,default=42)
    cli.add_argument("--lr",type=float,default=1e-4)
    cli.add_argument("--batch-size",type=int,default=4)
    cli.add_argument("--threads",type=int,default=4)
    cli.add_argument("--threshold",type=float,default=.60)
    args = cli.parse_args()
    if args.device=="cuda" and not torch.cuda.is_available():
        cli.error("CUDA indisponível neste ambiente")
    if min(args.batch_size,args.threads,args.epochs)<1 or not (0<args.lr and 0<=args.threshold<=1):
        cli.error("Hiperparâmetros inválidos")
    if args.command=="fit" and (args.reference is None or args.checkpoint is not None):
        cli.error("Treino requer referência humana aprovada e uma inicialização explícita")
    if args.command=="predict" and args.model!="hrnet" and args.checkpoint is None:
        cli.error("O candidato leve requer pesos treinados")
    if args.model!="hrnet" and args.initial:
        cli.error("Os candidatos leves usam inicialização aleatória durante o treino")
    if args.output.exists():
        raise FileExistsError(args.output)
    started=perf_counter()
    torch.set_num_threads(args.threads)
    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    random.seed(args.seed)
    config = PoseConfig.from_any(str(args.config))
    manifest=json.loads(args.manifest.read_text(encoding="utf-8"))
    if manifest["schemaVersion"]!=1 or manifest["landmarks"]!=list(POINTS):
        raise ValueError("Manifesto incompatível com o protocolo de cinco landmarks")
    frames=[frame for frame in manifest["frames"] if args.command=="predict" or frame["split"]=="train"]
    targets={frame["frameIndex"]:frame["timestampSec"] for frame in frames}
    if not frames or len(targets)!=len(frames) or (args.command=="fit" and manifest["partition"]!="development"):
        raise ValueError("Treino restrito a quadros de desenvolvimento únicos e autorizados")
    labels=development_labels(manifest,args.reference,targets,args.annotator) if args.command=="fit" else {}
    dataset=Dataset(args.manifest,manifest,NativeCrop(config),frames,labels)
    loader=torch.utils.data.DataLoader(dataset,batch_size=args.batch_size,shuffle=args.command=="fit")
    model, columns=build_model(args.model,config,args.initial)
    training = None
    if args.checkpoint:
        checkpoint=torch.load(args.checkpoint,map_location="cpu",weights_only=True)
        training = checkpoint["provenance"]
        if training["architecture"]!=args.model or training["configSha256"]!=digest(args.config):
            raise ValueError("O modelo ou pré-processamento diverge do checkpoint")
        model.load_state_dict(checkpoint["model"],strict=True)
    model.to(args.device)
    provenance=dict(architecture=args.model,configSha256=digest(args.config),
                    initializationSha256=digest(args.initial) if args.initial else None,
                    manifestSha256=digest(args.manifest), checkpointSha256=digest(args.checkpoint) if args.checkpoint else None,
                    referenceSha256=digest(args.reference) if args.reference else None, videoSha256=manifest["videoSha256"],
                    groupId=manifest["groupId"], trainingGroupId=training.get("groupId") if training else None,
                    torch=str(torch.__version__),hardware=torch.cuda.get_device_name() if args.device=="cuda" else "CPU",
                    device=args.device, seed=args.seed, epochs=args.epochs, lr=args.lr,batchSize=args.batch_size,
                    parameters=sum(p.numel() for p in model.parameters()),threads=args.threads,
                    trainerSha256=digest(__file__), approvedLandmarks=len(labels))
    result=fit(args,model,columns,loader,provenance) if args.command=="fit" else infer(args,model,columns,loader,dataset,manifest)
    if args.command=="predict" and training:
        same_group = training["videoSha256"]==manifest["videoSha256"] or training.get("groupId")==manifest["groupId"]
        result["trainingRelation"] = "development_replay" if same_group else "different_declared_group"
    (args.output/"report.json").write_text(json.dumps({**provenance,**result,"wallSeconds":perf_counter()-started},
                                                  indent=2)+"\n",encoding="utf-8")


if __name__=="__main__":
    main()
