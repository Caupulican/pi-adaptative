const checkSteps = ["Release staging tests", "Build", "Performance regressions", "Dependency fork installation"];

export function completeCiJobs() {
	return [
		{ name: "Build, check (ubuntu-latest)", steps: [...checkSteps, "Check"] },
		{ name: "Build, check (windows-latest)", steps: [...checkSteps, "Dependency hardening"] },
		...["ubuntu-latest", "windows-latest"].flatMap((label) => [
			{ name: `Provider regressions (${label})`, steps: ["Build", "Provider regressions"] },
			...["1/4", "2/4", "3/4", "4/4"].map((part) => (
				{ name: `Harness journeys ${part} (${label})`, steps: ["Build", "Harness journeys"] })),
		]),
	].map((job) => ({ ...job, status: "completed", conclusion: "success", steps: job.steps.map((name) => ({ name, conclusion: "success" })) }));
}
