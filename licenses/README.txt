The Dictator third-party notices
================================

The MIT license in the project root covers The Dictator's original code.
Dependencies, models and other third-party materials keep their own licenses.

Keyboard shortcuts
------------------
uiohook-napi 1.5.5 (MIT, Alexander Drozdov) includes libUIOHook
(Copyright 2006-2023 Alexander Barker), GNU LGPL version 3 or later.
See LGPL-3 and GPL-3. Its C sources, including the bundled version of
libUIOHook, and binding.gyp are in the npm package.
https://registry.npmjs.org/uiohook-napi/-/uiohook-napi-1.5.5.tgz

Audio encoding
--------------
wasm-media-encoders 0.7.0 (MIT, arseneyr) includes the LAME MP3 encoder
(GNU Library GPL version 2 or later, see LGPL-2), libogg and libvorbis
(see Ogg.txt and Vorbis.txt). The Dictator uses LAME to create MP3 files.
https://lame.sourceforge.io/
https://github.com/arseneyr/wasm-media-encoders/tree/4a45333baadbab312d1cc0911151dfad23157c51
https://github.com/arseneyr/lame/tree/98db548e8e851defbba3184125ce10725355c332

Source and rebuilding
---------------------
https://github.com/full-poulet/The-Dictator-Releases/releases

Use the app source for the version you installed. The Windows release
includes a library source archive with the native keyboard module and
encoder source, including the submodules needed to rebuild them.
You may modify these libraries, relink the application and reverse
engineer it to debug your changes.

For Windows, run npm ci from the Windows directory. To replace the native
keyboard module, build the modified uiohook-napi source with node-gyp
rebuild on Windows x64 using the Node.js C++ build tools. Copy the built
.node file over node_modules/uiohook-napi/prebuilds/win32-x64/uiohook-napi.node.
To replace the encoder, follow the encoder README (Emscripten, Node, Yarn
and make). Copy the rebuilt dist and wasm folders into
node_modules/wasm-media-encoders. Then run npm run dist:win:update
from the Windows directory to package the app with your replacements.

Speech recognition and runtime
------------------------------
sherpa-onnx (the next-gen Kaldi team) uses the Apache License 2.0.
ONNX Runtime is distributed under the MIT license. The Windows x64
runtime notices are in ONNX-Runtime-MIT.txt and ONNX-Runtime-Notices.txt.
See recording/silero_vad.LICENSE.txt for the Silero speech detector.
Speech models downloaded separately are subject to their own terms.

Electron includes its own license and Chromium notices. The licenses
provided by npm dependencies are in their folders in resources/app.asar.
See lazy-val.txt for the MIT terms of lazy-val by Vladimir Krivosheev.
