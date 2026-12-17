# Phonon (Gradium)

An on-device text-to-speech runtime from Gradium (the ex-Kyutai team): a
flow-matching LM turns text into Mimi codec latents, and the Mimi decoder
streams 24 kHz PCM. It runs on a single CPU core with no PyTorch — a fit for
low-power machines and short prompts.

VoiceStudio absorbed the runtime from `AbsorbedFunc/phonon-godot-TTS` (the
Godot GDExtension) and drives the same Rust `ptts` engine through its Python
bindings, so no Godot install or Rust toolchain is needed.

## What it does

- Text to speech at 24 kHz, mono.
- Preset voices from the checkpoint (`voices/` or `default-voice.safetensors`),
  plus the `gradium/phonon-voices` catalog when a voice is named there.
- Per-language text normalization (`en`, `fr`, `de`, `es`, `pt` fully; symbol
  spelling for `ar`, `hi`, `ko`, `pl`, `sv`, `fi`, `no`, `it`, `nl`, `ja`,
  `zh`, `da`, `tr`).
- No voice cloning and no text-driven voice design: the timbre comes from the
  checkpoint's voices.

## Enable it

1. Install the runtime into the app environment:

   ```bash
   uv pip install ptts
   ```

2. Download the checkpoint **yourself** — VoiceStudio never downloads weights.
   The default English model is
   [`gradium/phonon-31m-en`](https://huggingface.co/gradium/phonon-31m-en)
   (ModelScope mirror:
   [`gradium/phonon-31m-en`](https://modelscope.cn/models/gradium/phonon-31m-en)).
   A VPN may be required. Unpack it into:

   ```
   weights/phonon-31m-en/
     config.json
     tokenizer.json
     model.safetensors
     default-voice.safetensors
   ```

   Or point the engine at any local checkpoint directory:

   ```bash
   export OMNIVOICE_PHONON_MODEL=/path/to/phonon-40m-fr
   export OMNIVOICE_PHONON_LANG=fr   # normalization language
   ```

   An explicit `hf://gradium/phonon-31m-en` value is also accepted — that is a
   deliberate opt-in to the runtime's own download path.

3. Pick **phonon-godot-TTS (Phonon 31m)** in **Model Catalogue** → Engines,
   or pin it with `OMNIVOICE_TTS_BACKEND=phonon`. The row remains visible while
   setup is incomplete so its missing runtime or weights are discoverable.

## Quirks

- Availability needs both the `ptts` wheel and a local checkpoint. If the
  weights are missing, the backend terminal prints the Hugging Face and
  ModelScope links once per process instead of downloading anything.
- The 40M checkpoints (`fr`, `de`, `es`, `pt`) are gated on Hugging Face:
  accept the terms there, download them, and set `OMNIVOICE_PHONON_MODEL` to
  the local directory.
- Speed control maps to the runtime's `duration_delta` condition (negative is
  faster); values are clamped to ±0.5.
- CPU only. There is no CUDA/MPS path in the upstream runtime.

## API

The engine uses the standard routes — `POST /generate`,
`POST /v1/audio/speech`, and batch — with `engine: "phonon"` (or after pinning
it in Model Catalogue). Pass `voice` in the request extras to select a
checkpoint voice; an unknown name is resolved through the voice catalog.
