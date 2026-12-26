#pragma once

// Native simulation API as seen by scripts (see gpu_api.h for the annotation rules): a headless run reports its result to `nova sim`.

#include <string>

#include "nova/core/result.h"

namespace nova::script::api {

// @fn
/// Stores the result of this run (a JSON object text); the engine prints it in the run summary under "sim".
Result<void> simReport(const std::string& json);

// @fn
/// Ends the run after the current frame (the summary carries the last reported result).
Result<void> simFinish();

// @fn
/// While held, the engine does not end the run at `frames=N` and does not take the `autoshot=N` screenshot: a renderer that is still
/// converging (reference mode) holds until it has finished. Release it (false) when the image is ready.
Result<void> simHold(bool hold);

/// The last reported result ("" when none) and whether the script asked to finish. Read by the app.
std::string simResultJson();
bool simFinished();
bool simHeld();
void simReset();

}  // namespace nova::script::api
