#!/bin/bash
# Dedicated phone-conversation LLM: qwen3:14b pinned to the SECOND GPU so it
# never queues behind the main assistant model. OpenAI-compatible on :38596.
# GGML_BACKEND_PATH is what gives the generic llama-server binary its ROCm support.
export GGML_BACKEND_PATH=/usr/local/lib/ollama/rocm_v7_2/libggml-hip.so
export ROCR_VISIBLE_DEVICES=1
BLOB=/usr/share/ollama/.ollama/models/blobs/sha256-16a9369d0805f80b7377d25d87f937a90c05dc04ad79173a52001e42c9aab311
while true; do
  /usr/local/lib/ollama/llama-server --model "$BLOB" --port 38596 --host 127.0.0.1 \
    -c 8192 -ngl 99 --flash-attn on --cache-type-k q8_0 --cache-type-v q8_0 \
    --no-webui --no-log-prefix >> /tmp/phone_llm.log 2>&1
  echo "[phone_llm_supervisor] $(date -Is) server exited, restarting" >> /tmp/phone_llm.log
  sleep 2
done
