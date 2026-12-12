"""Create a feature-only ONNX copy of the frozen OFT ResNet-50 D backbone."""

import argparse
import json
from pathlib import Path
import sys

from fst_review_data import sha256

SOURCE = Path(__file__).resolve().parents[2] / "src-tauri" / "python"
sys.path.insert(0, str(SOURCE))
from oft_resnet50_d import load_manifest
from opencv_engine import write_json

LAST_BLOCK = "/model/backbone/layer4/layer4.2/act3/Relu_output_0"
FEATURE_WIDTH = 2048


def export(pose_directory, target):
    import onnx
    from onnx import TensorProto, helper

    manifest = load_manifest(pose_directory/"manifest.json")
    pin = manifest["files"]["pose.onnx"]
    source = pose_directory/"pose.onnx"
    if (target.exists() or source.resolve() == (target/"backbone.onnx").resolve()
            or source.stat().st_size != pin["sizeBytes"] or sha256(source) != pin["sha256"]):
        raise ValueError("Use the verified frozen pose model and a new output directory")
    original = onnx.load(source)
    graph = onnx.utils.Extractor(onnx.shape_inference.infer_shapes(original)).extract_model(["images"], [LAST_BLOCK])
    output, = graph.graph.output
    shape = output.type.tensor_type.shape.dim
    if len(shape) != 4 or shape[1].dim_value != FEATURE_WIDTH:
        raise ValueError("Unexpected ResNet-50 D backbone activation shape")
    # Average pooling preserves every channel while keeping the temporal input compact.
    graph.graph.node.extend([helper.make_node("GlobalAveragePool", [LAST_BLOCK], ["feature_map"]),
                             helper.make_node("Flatten", ["feature_map"], ["visual_features"], axis=1)])
    graph.graph.output.remove(output)
    graph.graph.output.extend([helper.make_tensor_value_info("visual_features", TensorProto.FLOAT, ["batch", FEATURE_WIDTH])])
    onnx.checker.check_model(graph)
    target.mkdir(parents=True)
    backbone = target/"backbone.onnx"
    onnx.save(graph, backbone)
    spine = dict(schema="fst-ofd50-backbone-1", stage="experimental FST", sourcePoseSha256=pin["sha256"],
                 backboneSha256=sha256(backbone), exportCodeSha256=sha256(Path(__file__)), sourceOutput=LAST_BLOCK,
                 pooling="global_average", inputSize=manifest["inputSize"], outputFeatures=FEATURE_WIDTH)
    write_json(target/"manifest.json", spine)
    print(json.dumps(spine, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pose-directory", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    export(args.pose_directory, args.output)
