"""Build step: convert the published Keras weights of PHTI-WS (printed-hw-segmentation, MIT) to ONNX and check the
converted model gives the same answers."""
import sys
import numpy as np
import tensorflow as tf
import tf2onnx
import onnxruntime as ort

src, dst = sys.argv[1], sys.argv[2]
m = tf.keras.models.load_model(src, compile=False)
assert m.input_shape == (None, 256, 256, 3), m.input_shape
tf2onnx.convert.from_keras(m, input_signature=(tf.TensorSpec((None, 256, 256, 3), tf.float32, name="input"),), opset=17, output_path=dst)
x = np.random.default_rng(1).random((2, 256, 256, 3), dtype=np.float32)
diff = float(np.abs(m.predict(x, verbose=0) - ort.InferenceSession(dst).run(None, {"input": x})[0]).max())
assert diff < 1e-4, diff
print("converted, max diff", diff)
