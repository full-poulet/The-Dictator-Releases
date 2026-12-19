const DEFAULT_LOCAL_MODEL_ID = "whisper-large-v3-turbo";

const LOCAL_LANGUAGE_OPTIONS = [
  { value: "", label: "Auto-detect" },
  { value: "de", label: "German / Swiss German" },
  { value: "en", label: "English" },
  { value: "fr", label: "French" },
  { value: "it", label: "Italian" }
];

// Keep downloads on pinned revisions that match exact byte sizes below.
const WHISPER_URL = "https://huggingface.co/csukuangfj/sherpa-onnx-whisper-turbo/resolve/2ca6ff69fc878651b770880507669577ac41c2ff";
const PARAKEET_URL = "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/ed5d745623472f97cfc2e6c2916ee248798fc5a8";
const WHISPER_METAL_URL = "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1";
const PARAKEET_METAL_URL = "https://huggingface.co/ggml-org/parakeet-GGUF/resolve/35156454d1a39de06863303dd209fd2bed6ee079";

const LOCAL_MODELS = [
  {
    id: "parakeet-v3-metal",
    name: "Parakeet v3 (Apple GPU)",
    shortLabel: "Parakeet v3 · Apple GPU (~640 MB)",
    description: "Low latency for English, German, French, Italian and other supported languages. Detects the language automatically.",
    type: "parakeet_metal",
    requiresMetalStt: true,
    supportsLanguageHint: false,
    sizeBytes: 668757119,
    files: [
      {
        name: "ggml-parakeet-tdt-0.6b-v3-q8_0.bin",
        url: `${PARAKEET_METAL_URL}/ggml-parakeet-tdt-0.6b-v3-q8_0.bin`,
        sizeBytes: 668757119
      }
    ],
    modelFiles: {
      model: "ggml-parakeet-tdt-0.6b-v3-q8_0.bin"
    }
  },
  {
    id: "whisper-large-v3-turbo-metal",
    name: "Whisper Large v3 Turbo (Apple GPU)",
    shortLabel: "Whisper Large v3 Turbo · Apple GPU (~550 MB)",
    description: "Multilingual dictation on Apple Silicon. Supports a language hint for German and Swiss German.",
    type: "whisper_metal",
    requiresMetalStt: true,
    supportsLanguageHint: true,
    sizeBytes: 574041195,
    files: [
      {
        name: "ggml-large-v3-turbo-q5_0.bin",
        url: `${WHISPER_METAL_URL}/ggml-large-v3-turbo-q5_0.bin`,
        sizeBytes: 574041195
      }
    ],
    modelFiles: {
      model: "ggml-large-v3-turbo-q5_0.bin"
    }
  },
  {
    id: "whisper-large-v3-turbo",
    name: "Whisper Large v3 Turbo (CPU)",
    shortLabel: "Whisper Large v3 Turbo · CPU (~990 MB)",
    description: "Multilingual dictation on the CPU. Supports a language hint for German and Swiss German.",
    type: "whisper",
    supportsLanguageHint: true,
    sizeBytes: 1036613791,
    files: [
      {
        name: "turbo-encoder.int8.onnx",
        url: `${WHISPER_URL}/turbo-encoder.int8.onnx`,
        sizeBytes: 674716297
      },
      {
        name: "turbo-decoder.int8.onnx",
        url: `${WHISPER_URL}/turbo-decoder.int8.onnx`,
        sizeBytes: 361080764
      },
      {
        name: "turbo-tokens.txt",
        url: `${WHISPER_URL}/turbo-tokens.txt`,
        sizeBytes: 816730
      }
    ],
    modelFiles: {
      encoder: "turbo-encoder.int8.onnx",
      decoder: "turbo-decoder.int8.onnx",
      tokens: "turbo-tokens.txt"
    }
  },
  {
    id: "parakeet-tdt-0.6b-v3",
    name: "Parakeet v3 (CPU)",
    shortLabel: "Parakeet v3 · CPU (~640 MB)",
    description: "Very fast on CPU; auto-detects German, English, French, Italian & more.",
    type: "nemo_transducer",
    supportsLanguageHint: false,
    sizeBytes: 670577784,
    files: [
      {
        name: "encoder.int8.onnx",
        url: `${PARAKEET_URL}/encoder.int8.onnx`,
        sizeBytes: 652282294
      },
      {
        name: "decoder.int8.onnx",
        url: `${PARAKEET_URL}/decoder.int8.onnx`,
        sizeBytes: 11845274
      },
      {
        name: "joiner.int8.onnx",
        url: `${PARAKEET_URL}/joiner.int8.onnx`,
        sizeBytes: 6355277
      },
      {
        name: "tokens.txt",
        url: `${PARAKEET_URL}/tokens.txt`,
        sizeBytes: 93939
      }
    ],
    modelFiles: {
      encoder: "encoder.int8.onnx",
      decoder: "decoder.int8.onnx",
      joiner: "joiner.int8.onnx",
      tokens: "tokens.txt"
    }
  }
];

module.exports = { DEFAULT_LOCAL_MODEL_ID, LOCAL_LANGUAGE_OPTIONS, LOCAL_MODELS };
