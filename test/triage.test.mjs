import { test } from "node:test";
import assert from "node:assert/strict";
import { triageIssue, planNight, mergeDecision, morningReport } from "../src/triage.mjs";

test("small code smell is auto-fix", () => {
  assert.equal(triageIssue({key:"A",type:"CODE_SMELL",severity:"MINOR",effort:"10min",status:"OPEN"}).action, "auto-fix");
});
test("vulnerability always human", () => {
  assert.equal(triageIssue({key:"B",type:"VULNERABILITY",severity:"MINOR",effort:"5min",status:"OPEN"}).action, "human");
});
test("blocker bug waits for human", () => {
  assert.equal(triageIssue({key:"C",type:"BUG",severity:"BLOCKER",effort:"5min",status:"OPEN"}).action, "human");
});
test("large effort waits", () => {
  assert.equal(triageIssue({key:"D",type:"BUG",severity:"MAJOR",effort:"2h",status:"OPEN"}).action, "human");
});
test("gate failure holds merge", () => {
  const plan = planNight([{key:"A",type:"CODE_SMELL",severity:"MINOR",effort:"10min",status:"OPEN"}]);
  assert.equal(mergeDecision({qualityGate:"ERROR",plan}).merge, false);
  assert.equal(mergeDecision({qualityGate:"OK",plan}).merge, true);
});
test("morning report lists human items", () => {
  const plan = planNight([{key:"B",type:"VULNERABILITY",severity:"CRITICAL",effort:"5min",status:"OPEN"}]);
  const r = morningReport({startedAt:"s",endedAt:"e",plan,decision:mergeDecision({qualityGate:"OK",plan}),qualityGate:"OK"});
  assert.match(r, /waiting for human: 1/); assert.match(r, /- B:/);
});
import { parseSonarIssues, parseQualityGate } from "../src/sonar.mjs";
test("sonar payload parses and unknown gate holds merge", () => {
  const issues = parseSonarIssues({issues:[{key:"K1",type:"CODE_SMELL",severity:"MINOR",effort:"10min",status:"OPEN"}]});
  assert.equal(planNight(issues).autoFix.length, 1);
  assert.equal(parseQualityGate({}), "UNKNOWN");
  assert.equal(mergeDecision({qualityGate:"UNKNOWN",plan:planNight(issues)}).merge, false);
  assert.deepEqual(parseSonarIssues(null), []);
});
test("plan carries issue fields the fixer needs", () => {
  const plan = planNight([{key:"A",type:"CODE_SMELL",severity:"MINOR",effort:"10min",status:"OPEN",component:"src/a.js",message:"use const",line:3}]);
  assert.equal(plan.autoFix[0].component, "src/a.js");
  assert.equal(plan.autoFix[0].message, "use const");
  assert.equal(plan.autoFix[0].line, 3);
});
test("sonar component strips project prefix, keeps line", () => {
  const [i] = parseSonarIssues({issues:[{key:"K1",type:"CODE_SMELL",severity:"MINOR",effort:"10min",status:"OPEN",component:"myproj:src/a.js",line:7,message:"m"}]});
  assert.equal(i.component, "src/a.js"); assert.equal(i.line, 7);
  const plan = planNight([i]);
  assert.equal(plan.autoFix[0].component, "src/a.js");
});
test("duplicate keys in one poll are planned once", () => {
  const i = {key:"A",type:"CODE_SMELL",severity:"MINOR",effort:"10min",status:"OPEN"};
  const plan = planNight([i, {...i}, {key:"B",type:"VULNERABILITY",severity:"MINOR",effort:"5min",status:"OPEN"}, {key:"B",type:"VULNERABILITY",severity:"MINOR",effort:"5min",status:"OPEN"}]);
  assert.equal(plan.autoFix.length, 1);
  assert.equal(plan.human.length, 1);
  assert.equal(plan.duplicates, 2);
  assert.equal(plan.total, 4);
});
test("keyless issue waits for human with a stable synthetic key", () => {
  const i = {key:null,type:"CODE_SMELL",severity:"MINOR",effort:"10min",status:"OPEN",component:"src/a.js",line:3,message:"use const"};
  const plan = planNight([i, {...i, component:"src/b.js"}, {...i}]);
  assert.equal(plan.autoFix.length, 0);
  assert.equal(plan.human.length, 2);
  assert.match(plan.human[0].key, /^malformed:/);
  assert.notEqual(plan.human[0].key, plan.human[1].key);
  assert.match(plan.human[0].reasons.join(";"), /missing issue key/);
  assert.equal(plan.duplicates, 1);
});
test("non-array issues payload fails loudly, never a silent empty night", () => {
  assert.throws(() => planNight(undefined), /needs an array/);
  assert.throws(() => planNight({ errors: [{ msg: "down" }] }), /needs an array/);
  assert.throws(() => planNight("issues"), /needs an array/);
});
test("null sonar row becomes keyless human item, parse survives", () => {
  const issues = parseSonarIssues({ issues: [null, "junk", { key: "K1", type: "CODE_SMELL", severity: "MINOR", effort: "10min", status: "OPEN" }] });
  const plan = planNight(issues);
  assert.equal(plan.autoFix.length, 1);
  assert.equal(plan.human.length, 1); // two malformed rows share one synthetic key
  assert.match(plan.human[0].key, /^malformed:/);
});
test("blank key is keyless; padded key trims to one identity", () => {
  const base = {type:"CODE_SMELL",severity:"MINOR",effort:"10min",status:"OPEN",component:"src/a.js",line:3,message:"use const"};
  const plan = planNight([{key:"   ",...base},{key:" A ",...base},{key:"A",...base}]);
  assert.equal(plan.human.length, 1);
  assert.match(plan.human[0].key, /^malformed:/);
  assert.equal(plan.autoFix.length, 1);
  assert.equal(plan.autoFix[0].key, "A");
  assert.equal(plan.duplicates, 1);
});

test("tiny effort auto-fixes, composite large effort waits", () => {
  assert.equal(triageIssue({key:"E",type:"CODE_SMELL",severity:"MINOR",effort:"2min",status:"OPEN"}).action, "auto-fix");
  assert.equal(triageIssue({key:"F",type:"CODE_SMELL",severity:"MINOR",effort:"1h30min",status:"OPEN"}).action, "human");
});
