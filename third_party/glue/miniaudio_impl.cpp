// Single translation unit that provides the miniaudio implementation (decoders for wav, mp3 and flac; no encoders, no generators).
// Third-party code: built without /WX.
#define MA_NO_ENCODING
#define MA_NO_GENERATION
#define MINIAUDIO_IMPLEMENTATION
#include <miniaudio.h>
