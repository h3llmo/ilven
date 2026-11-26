# syntax=docker/dockerfile:1
# Homework cleaner engine. Build context: integrations/homework-cleaner/engine
# Stage 1 converts the published weights of the handwriting detector (PHTI-WS, printed-hw-segmentation, MIT,
# Dutly et al. 2019) to ONNX: only the weights file is used (pinned commit, checked hash), never the project's binary.
FROM python:3.11-slim AS model
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
RUN pip install tensorflow-cpu==2.15.1 tf2onnx==1.16.1 onnxruntime==1.20.1 "protobuf<5" "numpy<2" h5py==3.11.0
ADD --checksum=sha256:a4fbfc32291159114f7d65014ac9fa33c0f3e296e3271b136fa2d3152d8b2f00 \
    https://raw.githubusercontent.com/Jumpst3r/printed-hw-segmentation/b23f26c2490e55fea64bc1e9b5676bf07fbb2f9b/FCN/models/fcnn_bin.h5 /m/fcnn_bin.h5
COPY convert.py /m/
RUN cd /m && python convert.py fcnn_bin.h5 fcn.onnx

FROM python:3.12-slim AS base
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app
COPY requirements.txt ./
RUN pip install -r requirements.txt
COPY --from=model /m/fcn.onnx /app/model/fcn.onnx

FROM base AS test
RUN pip install httpx==0.28.1
COPY engine.py app.py test_engine.py ./
RUN python -m unittest -v test_engine.py && touch /tested

FROM base
COPY --from=test /tested /tested
COPY engine.py app.py ./
USER 1000:1000
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log", "--no-server-header"]
