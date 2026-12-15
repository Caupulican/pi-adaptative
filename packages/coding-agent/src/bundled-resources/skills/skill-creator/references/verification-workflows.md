# Project verification workflows

Map the real user-visible outcome and the evidence that would establish it. Inspect project instructions and existing harnesses before proposing a new one. Document prerequisites, startup and readiness, stable interaction handles, expected results, evidence location and teardown. Cleanup only resources started by the run and retain the evidence.

A feature map should identify the user route and observable end state for each covered feature. Check source for drift, distinguish an unreachable route from an application defect, and name missing prerequisites. Keep commands and selectors current.

Prepare or maintain the workflow within the request. Running the application, tests, browser, probes or model trials requires the authorization applicable to that action. If execution is not authorized, report the workflow as unverified and preserve the commands for a future authorized run.
