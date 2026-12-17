# M5-TTS (ASLP-lab)

A compact language-model text-to-speech system: a 50M-parameter LM (30M
temporal backbone + 20M local decoder) drives a Qwen3-TTS speech codec at
24 kHz. It supports multilingual and Chinese-dialect synthesis and zero-shot
voice cloning from a short reference clip.

VoiceStudio absorbed the runtime from `AbsorbedFunc/M5-TTS` and drives the same
reusable inference API (`space/m5_infer.py`) in-process, so no FastAPI sidecar,
Godot process, or download step is needed at synthesis time.

## What it does

- Zero-shot voice cloning from a reference clip (+ its transcript).
- Languages: `zh`, `yue`, `wu`, `en`, `de`, `fr`, `ja`, `ko`.
- 24 kHz mono output.
- No preset voices and no text-driven voice design: the timbre comes from the
  reference clip, so a voice profile (or a reference upload) is required.

## Enable it

1. Install the inference dependencies into the app environment:

   ```bash
   uv pip install qwen-tts==0.0.3 transformers==4.57.3 accelerate soundfile
   ```

2. The checkpoint and codec ship inside the absorbed tree — VoiceStudio reads
   them from project-relative paths and never downloads weights from code:

   ```
   AbsorbedFunc/M5-TTS/
     space/model/model.safetensors          # LM checkpoint
     space/grpo_m5/                         # runtime
     space/m5_infer.py                      # inference API
     hf_cache/hub/models--Qwen--Qwen3-TTS-12Hz-1.7B-Base/snapshots/<hash>/speech_tokenizer/
   ```

   If a piece is missing, the backend terminal prints the download links once
   per process:

   - Model: <https://huggingface.co/ASLP-lab/M5-TTS> (mirror:
     <https://modelscope.cn/models/ASLP-lab/M5-TTS>)
   - Codec: <https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-Base> (mirror:
     <https://modelscope.cn/models/Qwen/Qwen3-TTS-12Hz-1.7B-Base>)

   Paths can be overridden without copying anything:

   ```bash
   export OMNIVOICE_M5_TTS_DIR=/path/to/M5-TTS/space
   export OMNIVOICE_M5_TTS_MODEL=/path/to/model.safetensors
   export OMNIVOICE_M5_TTS_CODEC=/path/to/speech_tokenizer
   ```

3. Pick **M5-TTS** in **Model Catalogue** → Engines, or pin it with
   `OMNIVOICE_TTS_BACKEND=m5-tts`. The row remains visible while setup is
   incomplete so missing dependencies or weights are discoverable.

## Quirks

- Text normalization runs in native mode (`tn="none"`): the absorbed runtime
  ships the lightweight frontend, not WeTextProcessing.
- Uses CUDA when available, otherwise CPU; there is no MPS path.
- The LM decodes one chunk at a time, so long scripts are rendered chunk by
  chunk; the engine output is still a single waveform.
- Requires a reference clip. Selecting the engine without a saved voice profile
  fails fast with an explicit message instead of speaking in a default voice.
