import test from "node:test";
import assert from "node:assert/strict";
import {
  jobRemovalPreview,
  removeJobAndLinkedArtifacts,
  sameJobRemovalScope,
} from "../../../apps/job-hunt-hq/app/job-removal-model.mjs";

const state = {
  jobs: [{ id: "job", title: "模拟岗位" }, { id: "keep" }],
  resume: { versionId: "current", jobId: "job", markdown: "PRIVATE_MARKER" },
  versions: [{ versionId: "old", jobId: "job" }, { versionId: "other", jobId: "keep" }],
  jobResearch: [{ id: "report", jobId: "job" }],
  preparationPlans: [{ id: "plan", jobIds: ["job", "keep"] }],
  interviewDebriefs: [{ id: "review", jobId: "job" }],
  interviewSets: [{ id: "set-a", jobId: "job" }, { id: "set-b", jobId: "job" }],
  mockInterviewSessions: [{ id: "session", interviewSetId: "set-a" }, { id: "timed", interviewSetId: "" }],
  questionBank: [{ id: "question", sourceSetIds: ["set-a"], sourceRefs: ["real-interview:review"] }],
  jdIntakeItems: [{ id: "intake", jobIds: ["job"], status: "imported" }],
};

test("equal removal counts do not authorize replacement records or different references", () => {
  const preview = jobRemovalPreview(state, "job");
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_MARKER/);
  for (const [field, key] of [
    ["resume", "versionId"], ["versions", "versionId"], ["jobResearch", "id"],
    ["preparationPlans", "id"], ["interviewDebriefs", "id"], ["interviewSets", "id"],
    ["mockInterviewSessions", "id"], ["questionBank", "id"], ["jdIntakeItems", "id"],
    ["mockInterviewSessions", "interviewSetId"], ["questionBank", "sourceSetIds"], ["questionBank", "sourceRefs"],
  ]) {
    const next = structuredClone(state);
    const item = field === "resume" ? next.resume : next[field][0];
    item[key] = { interviewSetId: "set-b", sourceSetIds: ["set-b"], sourceRefs: [] }[key] || "replacement";
    if (field === "interviewSets") next.mockInterviewSessions[0].interviewSetId = item.id;
    assert.deepEqual(jobRemovalPreview(next, "job"), preview);
    assert.equal(sameJobRemovalScope(state, next, "job"), false, field + "." + key);
  }
});

test("removal excludes unrelated edits and standalone practice, regardless of ordering", () => {
  const next = structuredClone(state);
  next.jobs[0] = { title: "模拟岗位", id: "job" };
  next.versions[1].versionId = "unrelated";
  next.mockInterviewSessions[1].id = "another-timed-session";
  next.preparationPlans[0].jobIds.reverse();
  for (const list of Object.values(next)) if (Array.isArray(list)) list.reverse();
  assert.equal(sameJobRemovalScope(state, next, "job"), true);
  const { next: remaining } = removeJobAndLinkedArtifacts(next, "job");
  assert.deepEqual(remaining.mockInterviewSessions.map(item => item.id), ["another-timed-session"]);
  assert.deepEqual(remaining.questionBank[0].sourceSetIds, []);
  assert.deepEqual(remaining.questionBank[0].sourceRefs, []);
  assert.equal(remaining.jdIntakeItems[0].status, "needs_review");
});
