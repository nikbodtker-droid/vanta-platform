# VANTA AI Referee / Vision Worker — GPU-ready image for RunPod (CUDA) and CPU.
# Includes FFmpeg, OpenCV, PaddleOCR + PaddlePaddle, EasyOCR/PyTorch and YOLOv8
# (ultralytics). Hardware detection in hardware.py selects CUDA when
# torch.cuda.is_available() is True and otherwise runs on CPU Fallback.

FROM pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime

ARG DEBIAN_FRONTEND=noninteractive
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HOST=0.0.0.0 \
    PORT=8000 \
    AI_DEVICE=auto

# FFmpeg + OpenCV runtime libraries + fonts for OCR debugging.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ffmpeg \
        libgl1 \
        libglib2.0-0 \
        libsm6 \
        libxext6 \
        libxrender1 \
        libgomp1 \
        libgstreamer1.0-0 \
        libgstreamer-plugins-base1.0-0 \
        fonts-dejavu-core \
        ca-certificates \
        curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install Python dependencies first for Docker layer caching.
COPY requirements.txt ./
RUN python -m pip install --upgrade pip setuptools wheel \
    && python -m pip install -r requirements.txt

COPY . .
RUN mkdir -p /app/proofs

EXPOSE 8000

# Every endpoint requires X-VANTA-WORKER-SECRET (AI_WORKER_SECRET env var).
HEALTHCHECK --interval=30s --timeout=6s --start-period=30s --retries=3 \
    CMD python -c "import os, urllib.request; req = urllib.request.Request('http://127.0.0.1:8000/healthz', headers={'X-VANTA-WORKER-SECRET': os.environ.get('AI_WORKER_SECRET', '')}); urllib.request.urlopen(req, timeout=5)" || exit 1

# Single uvicorn worker: vision sessions and the Helix rate queue are in-process state.
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
