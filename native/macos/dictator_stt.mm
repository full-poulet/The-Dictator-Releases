// This module lives in a dedicated utility process. The parent serializes requests and
// retires the entire process on a model change or after ten minutes of inactivity.
#include <whisper.h>
#include <parakeet.h>
#include <ggml-backend.h>
#include <node_api.h>
#include <climits>
#include <string>

namespace {
whisper_context* whisper = nullptr;
parakeet_context* parakeet = nullptr;

std::string readString(napi_env env, napi_value value) {
  size_t size = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &size) != napi_ok) return "";
  std::string result(size, '\0');
  napi_get_value_string_utf8(env, value, result.data(), size + 1, &size);
  return result;
}

napi_value fail(napi_env env, const char* message) {
  napi_throw_error(env, nullptr, message);
  return nullptr;
}

// Use only the packaged Metal, CPU and BLAS plugins. Keep model loading off the UI process.
napi_value load(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc != 3) return fail(env, "Missing model location.");
  if (whisper || parakeet) return nullptr;
  const auto type = readString(env, args[0]);
  const auto file = readString(env, args[1]);
  const auto lib = readString(env, args[2]);
  whisper_log_set([](ggml_log_level, const char*, void*) {}, nullptr);
  parakeet_log_set([](ggml_log_level, const char*, void*) {}, nullptr);
  ggml_backend_load_all_from_path(lib.c_str());
  if (type == "whisper_metal") {
    auto params = whisper_context_default_params();
    params.use_gpu = true;
    params.flash_attn = true;
    whisper = whisper_init_from_file_with_params(file.c_str(), params);
  } else if (type == "parakeet_metal") {
    auto params = parakeet_context_default_params();
    params.use_gpu = true;
    parakeet = parakeet_init_from_file_with_params(file.c_str(), params);
  }
  if (!whisper && !parakeet) return fail(env, "Could not load the Apple GPU model. Check the download or choose a CPU model.");
  return nullptr;
}

// The caller owns the PCM view for this entire call. No second copy of the take is needed.
napi_value transcribe(napi_env env, napi_callback_info info) {
  size_t argc = 3, count = 0;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  napi_typedarray_type type;
  void* raw = nullptr;
  if (argc != 3 || napi_get_typedarray_info(env, args[0], &type, &count, &raw, nullptr, nullptr) != napi_ok ||
      type != napi_float32_array || !raw || !count || count > INT_MAX) return fail(env, "Expected mono PCM audio.");
  const auto* pcm = static_cast<const float*>(raw);
  std::string text;
  if (whisper) {
    const auto language = readString(env, args[1]);
    const auto prompt = readString(env, args[2]);
    auto params = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
    params.language = language.empty() ? "auto" : language.c_str();
    params.initial_prompt = prompt.empty() ? nullptr : prompt.c_str();
    params.print_progress = params.print_realtime = params.print_special = params.print_timestamps = false;
    // Let Whisper track timing internally so repeated quiet words stay in the result.
    params.no_context = true;
    params.suppress_blank = params.suppress_nst = true;
    params.n_threads = 6;
    if (whisper_full(whisper, params, pcm, (int)count)) return fail(env, "Whisper transcription failed.");
    for (int i = 0; i < whisper_full_n_segments(whisper); i++) {
      if (const char* segment = whisper_full_get_segment_text(whisper, i)) text += segment;
    }
  } else if (parakeet) {
    auto params = parakeet_full_default_params(PARAKEET_SAMPLING_GREEDY);
    params.n_threads = 6;
    params.no_context = true;
    if (parakeet_full(parakeet, params, pcm, (int)count)) return fail(env, "Parakeet transcription failed.");
    for (int i = 0; i < parakeet_full_n_segments(parakeet); i++) {
      if (const char* segment = parakeet_full_get_segment_text(parakeet, i)) {
        if (!text.empty()) text += " ";
        text += segment;
      }
    }
  } else return fail(env, "Load a speech model first.");
  napi_value result;
  napi_create_string_utf8(env, text.data(), text.size(), &result);
  return result;
}

napi_value init(napi_env env, napi_value exports) {
  // A normal process exit must return Metal buffers before ggml unloads its devices.
  napi_add_env_cleanup_hook(env, [](void*) {
    if (whisper) whisper_free(whisper);
    if (parakeet) parakeet_free(parakeet);
  }, nullptr);
  const napi_property_descriptor props[] = {
    {"load", nullptr, load, nullptr, nullptr, nullptr, napi_default_method, nullptr},
    {"transcribe", nullptr, transcribe, nullptr, nullptr, nullptr, napi_default_method, nullptr}
  };
  napi_define_properties(env, exports, 2, props);
  return exports;
}
}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
