# syntax=docker/dockerfile:1.29
#
# Single-container restitch image. One bun process supervises:
#   - stitchd (CUDA compositor; also serves RTSP, HLS and WebRTC/WHEP, and
#     republishes each camera verbatim at raw/<name>)
#   - whisper-server (CUDA)
#   - dashboard HTTP server
#
# No ffmpeg or ffprobe binary ships here: stitchd static-links libav* and does
# both jobs they used to do — `stitchd --probe` reports camera geometry at
# startup, and /api/snapshot renders thumbnails from frames already on the GPU.
#
# Built with --gpus all on the target host. NVIDIA_DRIVER_CAPABILITIES
# includes 'video' so NVENC/NVDEC encoder libraries are mounted in.

# --- builder: whisper.cpp with cuBLAS ---
FROM nvidia/cuda:13.5.1-devel-ubuntu24.04 AS whisper-builder

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq && \
    apt-get install -y -qq --no-install-recommends \
        build-essential cmake git ca-certificates && \
    rm -rf /var/lib/apt/lists/*

ARG WHISPER_REF=v1.8.7
# nvidia/cuda:*-devel ships libcuda.so as a stub at .../stubs/ but cmake's
# find_library only looks in the standard lib dir, so ggml's CUDA driver
# symbols (cuMemCreate, cuGetErrorString, ...) come back undefined.
# Symlinking the stub into the standard location lets the link succeed.
# At runtime the real libcuda.so comes from the host driver via the
# nvidia-container-toolkit and shadows the stub.
RUN ln -sf /usr/local/cuda/lib64/stubs/libcuda.so /usr/local/cuda/lib64/libcuda.so && \
    ln -sf /usr/local/cuda/lib64/stubs/libcuda.so /usr/local/cuda/lib64/libcuda.so.1
# Repo moved from ggerganov to ggml-org. Note the binary names changed
# from `server`/`main` to `whisper-server`/`whisper-cli` in 1.8.x.
# One CUDA architecture and a bounded job count. Both matter on a 2-core, 7 GB
# GitHub-hosted runner: ggml has dozens of .cu files, and a bare `-j` means
# UNLIMITED parallel jobs to make, so nvcc x architectures x files starved the
# runner agent until GitHub declared it lost (2026-09-18, after 52 minutes).
# sm_89 is Ada, the RTX 4090 in the GPU host; override CUDA_ARCH for another GPU.
ARG CUDA_ARCH=89
RUN git clone --depth 1 --branch "${WHISPER_REF}" \
        https://github.com/ggml-org/whisper.cpp.git /opt/whisper.cpp && \
    cd /opt/whisper.cpp && \
    cmake -B build \
        -DBUILD_SHARED_LIBS=OFF \
        -DGGML_CUDA=ON \
        -DCMAKE_CUDA_ARCHITECTURES="${CUDA_ARCH}" \
        -DWHISPER_BUILD_TESTS=OFF \
        -DWHISPER_BUILD_EXAMPLES=ON \
        -DWHISPER_BUILD_SERVER=ON && \
    cmake --build build -j"$(nproc)" --config Release --target whisper-server whisper-cli whisper-quantize


# --- builder: the libav* libraries stitchd links ---
# ffmpeg here is only libavformat / libavcodec / libavutil / libswresample,
# built static and linked into stitchd for RTSP demux, NVDEC/NVENC (through
# ffnvcodec, whose headers are MIT) and audio resampling. No programs, no
# libavfilter, nothing nonfree: the build is plain LGPL, so the image is
# redistributable — which matters now that it is published to GHCR and pinned
# by the ops repo instead of being built on the box.
#
# Until 2026-09-19 this stage was configured --enable-nonfree --enable-libnpp
# --enable-cuda-nvcc for transpose_npp / scale_npp and ffmpeg's own CUDA
# filters. Those served the retired ffmpeg-filtergraph compositor; stitchd does
# its compositing in its own CUDA kernels and never linked libavfilter, so the
# flags only made the libraries unredistributable on paper.
FROM nvidia/cuda:13.5.1-devel-ubuntu24.04 AS ffmpeg-builder

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq && \
    apt-get install -y -qq --no-install-recommends \
        build-essential git ca-certificates pkg-config yasm nasm && \
    rm -rf /var/lib/apt/lists/*

# ffnvcodec: dlopen-based NVENC/NVDEC headers (no libcuda link needed at
# build time). n13.x needs driver >= 570; the GPU host runs 595.
ARG FFNVCODEC_REF=n13.0.19.0
RUN git clone --depth 1 --branch "${FFNVCODEC_REF}" \
        https://github.com/FFmpeg/nv-codec-headers.git /opt/nv-codec-headers && \
    make -C /opt/nv-codec-headers install

# Pinned source build (the BtbN download tracked 'latest', so the binary could
# silently drift between image rebuilds — this pins it for good).
ARG FFMPEG_REF=n7.1.5
RUN git clone --depth 1 --branch "${FFMPEG_REF}" \
        https://github.com/FFmpeg/FFmpeg.git /opt/ffmpeg-src
# Libraries only. --disable-avfilter also drops the CUDA filter kernels (and
# the nvcc / NPP dependencies they carried); nvenc, nvdec and cuvid are picked
# up automatically from the ffnvcodec headers installed above.
RUN cd /opt/ffmpeg-src && \
    ./configure \
        --prefix=/opt/ffmpeg \
        --disable-doc \
        --disable-programs \
        --disable-avfilter \
        --disable-avdevice \
        --disable-postproc && \
    make -j"$(nproc)" && \
    make install


# --- builder: stitchd, the custom CUDA compositor (compositor/) ---
# Compiles against the libav* we just built (/opt/ffmpeg) + the CUDA toolkit
# for its own kernels. Reuses the ffmpeg-builder stage so it has the static
# libav*, headers, pkgconfig and nvcc already in place.
FROM ffmpeg-builder AS compositor-builder
RUN apt-get update -qq && \
    apt-get install -y -qq --no-install-recommends cmake git libssl-dev && \
    rm -rf /var/lib/apt/lists/*

# libdatachannel: ICE + DTLS-SRTP + SDP for stitchd's WebRTC output.
# Deliberately NOT hand-rolled — DTLS-SRTP is the one piece of this project
# where a subtle mistake is a security bug rather than a glitch.
# Pinned to a tag so a rebuild can't silently change the transport stack.
# Static, and with the bundled libjuice ICE backend: libjuice is what provides
# enableIceUdpMux, i.e. many peers sharing ONE UDP port — required because the
# office WAN forward points at exactly 8189.
ARG LIBDATACHANNEL_VERSION=v0.22.5
RUN git clone --depth 1 --branch "${LIBDATACHANNEL_VERSION}" --recurse-submodules \
        https://github.com/paullouisageneau/libdatachannel.git /tmp/libdatachannel && \
    cmake -S /tmp/libdatachannel -B /tmp/libdatachannel/build \
        -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_INSTALL_PREFIX=/opt/libdatachannel \
        -DBUILD_SHARED_LIBS=OFF \
        -DNO_EXAMPLES=ON -DNO_TESTS=ON \
        -DUSE_GNUTLS=OFF -DUSE_NICE=OFF && \
    cmake --build /tmp/libdatachannel/build -j"$(nproc)" && \
    cmake --install /tmp/libdatachannel/build && \
    rm -rf /tmp/libdatachannel

COPY compositor /opt/compositor
RUN cmake -S /opt/compositor -B /opt/compositor/build \
        -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_PREFIX_PATH=/opt/ffmpeg && \
    PKG_CONFIG_PATH=/opt/ffmpeg/lib/pkgconfig \
        cmake --build /opt/compositor/build -j"$(nproc)"


# --- runtime ---
FROM nvidia/cuda:13.5.1-runtime-ubuntu24.04

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq && \
    apt-get install -y -qq --no-install-recommends \
        ca-certificates curl xz-utils tar jq unzip \
        libgomp1 \
        iproute2 procps && \
    apt-get purge -y -qq "cuda-compat-$(echo "$CUDA_VERSION" | cut -d. -f1,2 | tr . -)" && \
    rm -rf /var/lib/apt/lists/*
# cuda-compat goes because it breaks the GPU when the host driver changes. The
# Container Toolkit decides at container *create* whether to put the compat
# libcuda ahead of the host's, and that choice outlives restarts. Created under
# host driver 595, restitch kept loading compat 620.70 after the GPU host moved to
# 620.73. Every cuInit then failed with CUDA_ERROR_SYSTEM_DRIVER_MISMATCH until
# the container was recreated. The 13.x runtime runs on any >= 580 host driver
# without it.


# stitchd, the CUDA compositor. It is the only compositor.
# Static-links libav*; its only dynamic CUDA dependency is libcudart, from the
# runtime image.
COPY --from=compositor-builder /opt/compositor/build/stitchd /usr/local/bin/stitchd

# Bun (TypeScript runtime). Bun's installer scopes to BUN_INSTALL.
ARG BUN_VERSION=1.3.0
RUN curl -fsSL https://bun.sh/install | \
    BUN_INSTALL=/usr/local bash -s "bun-v${BUN_VERSION}" && \
    bun --version

# whisper-server + whisper-cli from the builder stage, and whisper-quantize,
# which the entrypoint uses to make the model restitch runs (see there)
COPY --from=whisper-builder /opt/whisper.cpp/build/bin/whisper-server   /usr/local/bin/whisper-server
COPY --from=whisper-builder /opt/whisper.cpp/build/bin/whisper-cli      /usr/local/bin/whisper-cli
COPY --from=whisper-builder /opt/whisper.cpp/build/bin/whisper-quantize /usr/local/bin/whisper-quantize

# Restitch source
WORKDIR /opt/restitch
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY tsconfig.json ./
COPY src ./src

# Models live on a named volume mounted by docker-compose. The entrypoint
# downloads them on first run if the volume is empty (saves ~1.5 GB on
# every image push/pull and avoids baking large files into the image).
ENV WHISPER_MODELS_DIR=/var/lib/whisper-models
VOLUME /var/lib/whisper-models

# Config is mounted by the host (ops owns it: servers/<gpu-host>/stacks/restitch
# in github.com/cinderblock/ops). Read-only inside the container.
VOLUME /etc/restitch

# NVIDIA Container Toolkit reads these to mount the right driver libs:
#   compute = CUDA (whisper)
#   video   = NVENC/NVDEC (ffmpeg encoder + cuvid decoder)
ENV NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=compute,video

COPY containers/restitch/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENTRYPOINT ["/entrypoint.sh"]
CMD ["bun", "run", "src/index.ts", "--config", "/etc/restitch/config.yaml"]
