---
name: explain-video
description: "Produce a bespoke explainer video or narrated walkthrough with a script, storyboard, visual scenes and captions. Use when a video is requested."
triggers: ["narrated explainer", "vídeo explicativo", "vídeo narrado"]
effects: [external-write, network, external-binary, secret]
---

# Explain With a Video

## How to use the skill

Use this skill for a requested video. Choose the requested or configured writing style for narration. Build in stages and report the cause of a blocked stage.

Freedom Dial: High Freedom for visual metaphors and pacing. Low Freedom for facts, credentials and external calls.

## North Star

A short video that builds one idea per scene in step with the narration, with every claim taken from the real source, every check reported as it ran, and no credential or grant exceeded.

## Core Sections

### Style contract (3b1b-derived logic, own styling)

- One idea per scene. Build the picture piece by piece in step with the narration. Show a transformation, not a slide.
- Intuition first, then the formal statement, then a check on a concrete example.
- Fixed meaning per color and shape for the whole video. Dark background, high contrast, large type.
- Use a comfortable speaking pace and pauses after new ideas. Fit the duration to the request.
- Do not copy another creator's assets, music, voice or code. Reuse the method, not the styling.

### Pipeline

1. Identify available tools from the environment or existing information. Run tool checks only when permitted. If an essential tool is missing, report the blocker and possible alternatives.
2. Script. Write `script.md`: scenes, each with narration text and a visual note. Read the real source for every claim.
3. Storyboard. One line per scene: start state, the transformation, end state, expected duration from word count.
4. If narration is requested, generate audio using an authorized method. When permitted, measure audio duration to set scene timing.
5. Visuals. Preferred engine: Manim when installed. Otherwise render frames from an HTML canvas or SVG sequence with a headless browser, or draw with a script and assemble with `ffmpeg`. One script per scene so a failed scene reruns alone.
6. Assemble the scenes and requested audio. Burn in or provide sidecar captions from the script text (`.srt`).
7. When permitted, inspect the output streams and duration with `ffprobe` and review representative frames. Report what ran and what remains unverified. A silent video has no audio stream.
8. Deliver the MP4, `script.md`, captions and scene sources to `${PI_EXPLAINERS_DIR:-${TMPDIR:-/tmp}/pi-explainers}/<slug>/`, or where the owner names. Never in tracked docs. Never commit unless asked.

Renders longer than 15 seconds run as managed background runs with an event-driven terminal signal; never poll.

### Narration and credentials

This skill declares `effects` (external writes, network, external binaries, secrets), so the host offers it to the main session only. A worker never sees it: a worker reports what it found and the main session produces the video.

- ElevenLabs is an optional paid external service. Use it only with the owner's authorization for the service and its cost. Narration text leaves the machine. Keep credentials out of conversation, arguments, logs and files, and use the available secret mechanism.
- Consider installed local TTS when narration is requested. If no authorized narration is available, report the limitation. Offer captions when a silent video would meet the request.
- A failed API call is a blocker with the response status. Do not substitute silently.

## Anti-Patterns

- Do not fabricate results, durations or checks. Report what ran.
- Do not exceed the owner's grant: no installs, publishing or uploads without approval.

## Examples

- "Make a 3b1b-style video on how a hash map resizes": survey tools, write `script.md` with one scene per idea (buckets, load factor, resize, rehash on a concrete example), generate narration per scene with a local TTS, size each scene to its measured audio, render with Manim when installed, assemble with `ffmpeg`, and report the `ffprobe` result and the per-scene frames viewed.
- The owner asks for ElevenLabs narration and has set `ELEVENLABS_API_KEY`: take `model_id` and `voice_id` from the account, send only the narration text, and treat a failed call as a blocker with its status.
- If no authorized TTS is available, explain the limitation and offer a silent captioned video when suitable.

## Self-Check

- Did I stop at the first failing stage and report its real cause?
- Does every claim in `script.md` come from the real source?
- Did each scene length come from the measured audio?
- Did I report the streams and visual checks actually inspected, including when the result is silent or unverified?
- Did the key stay out of conversation, tool arguments, logs, files and the script?
- Did I install, publish or upload nothing without approval?

## Known Gaps

- The host offers this skill to the main session only; a worker cannot produce the video.
- Output quality depends on the tools already installed (Manim, `ffmpeg`, a local TTS, a headless browser). The skill proposes installs and stops; it does not install.
- Without authorized narration, a silent captioned video may be possible. State this limit before treating narration as complete.
