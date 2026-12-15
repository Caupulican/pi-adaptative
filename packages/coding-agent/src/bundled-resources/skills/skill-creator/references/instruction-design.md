# Instruction design

Describe one job in the words its user would use. Include the capability and relevant context early in the description. Review neighboring skills for overlapping triggers and decide which owns each outcome. Avoid generic expert personas and claims that a phrase must always trigger a skill.

Use judgment and decision criteria where many answers can work. Use exact formats, inputs, failure conditions and bounded steps where the contract requires them. Keep context-specific details in references and say when to read them. Name the expected artifact, evidence and known limits. A real example and an adjacent negative case help a reader test the boundary.

For an autonomous workflow, describe the goal, durable state, checks, stop conditions and handoff. Respect the current user's permissions for writes, review, tests, external effects and delegation. An existing instruction does not independently authorize them.
