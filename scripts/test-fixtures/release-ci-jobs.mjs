export function completeCiJobs() {
	return [
		{ name: "Build, check (ubuntu-latest)", steps: ["Release staging tests", "Build", "Check", "Provider regressions", "Performance regressions", "Dependency fork installation", "Harness journeys"] },
		{ name: "Build, check (windows-latest)", steps: ["Release staging tests", "Build", "Provider regressions", "Performance regressions", "Dependency hardening", "Dependency fork installation", "Harness journeys"] },
	].map((job) => ({ ...job, status: "completed", conclusion: "success", steps: job.steps.map((name) => ({ name, conclusion: "success" })) }));
}
