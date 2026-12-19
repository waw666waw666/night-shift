#!/usr/bin/env node
// Usage: node src/cli.mjs issues.json [gate.json]  -> prints morning report
import { readFileSync } from "node:fs";
import { parseSonarIssues, parseQualityGate } from "./sonar.mjs";
import { planNight, mergeDecision, morningReport } from "./triage.mjs";
const [issuesPath, gatePath] = process.argv.slice(2);
if (!issuesPath) { console.error("usage: cli.mjs issues.json [gate.json]"); process.exit(2); }
const plan = planNight(parseSonarIssues(JSON.parse(readFileSync(issuesPath, "utf8"))));
const qualityGate = gatePath ? parseQualityGate(JSON.parse(readFileSync(gatePath, "utf8"))) : "UNKNOWN";
const decision = mergeDecision({ qualityGate, plan });
process.stdout.write(morningReport({ startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), plan, decision, qualityGate }));
