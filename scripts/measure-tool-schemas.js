#!/usr/bin/env node
/**
 * Tool-schema token budget + round-trip measurement.
 *
 * Answers two numbers that any "code mode" discussion needs before arguing:
 *
 *   1. How many tokens of tool schemas does every single request carry?
 *      (measured exactly as ChatViewProvider.contextOverhead() does it:
 *       countTokens(JSON.stringify(tools)), the same ~4-chars-per-token
 *       heuristic the context manager uses)
 *   2. How many model round-trips does a real turn take?
 *      (from the persistent turn-outcome counters in
 *       .ado-code/metrics/turn-outcomes.json — the loop's own telemetry,
 *       not an estimate)
 *
 * Multiplied together they give the schema tokens spent per turn — the number
 * deferred/lazy schema loading is meant to cut.
 *
 * Usage: node scripts/measure-tool-schemas.js [--json]
 * Requires a build: npm run compile
 */

const fs = require('fs');
const path = require('path');

require('./vscode-stub.js'); // tools.js imports vscode at module scope

const OUTCOMES = '.ado-code/metrics/turn-outcomes.json';

function loadBuild() {
  const toolsPath = path.join(__dirname, '..', 'out', 'llm', 'tools.js');
  if (!fs.existsSync(toolsPath)) {
    console.error('out/llm/tools.js is missing — run `npm run compile` first.');
    process.exit(1);
  }
  const tools = require(toolsPath);
  const tokenCounter = require(path.join(__dirname, '..', 'out', 'llm', 'context', 'tokenCounter.js'));
  const system = require(path.join(__dirname, '..', 'out', 'llm', 'prompts', 'system.js'));
  const modes = require(path.join(__dirname, '..', 'out', 'llm', 'modes.js'));
  const gate = require(path.join(__dirname, '..', 'out', 'llm', 'tools', 'schemaGate.js'));
  return { tools, countTokens: tokenCounter.countTokens, system, modes, gate };
}

/**
 * The static (turn-invariant) part of the system prompt, with every tool
 * advertised and no per-turn sections (memory, to-do, understanding) — the
 * floor that every request pays on top of the tool schemas.
 */
function staticSystemPrompt(system, modes, toolNames) {
  try {
    return system.generateSystemPrompt({
      mode: modes.getDefaultMode(),
      workspacePath: 'workspace',
      os: process.platform,
      availableTools: toolNames,
    });
  } catch (err) {
    console.error('system prompt measurement failed:', err.message);
    return '';
  }
}

function percentile(sorted, p) {
  if (sorted.length === 0) { return 0; }
  const i = Math.min(sorted.length - 1, Math.floor((p / 100) * (sorted.length - 1)));
  return sorted[i];
}

function readOutcomes() {
  if (!fs.existsSync(OUTCOMES)) { return null; }
  try {
    return JSON.parse(fs.readFileSync(OUTCOMES, 'utf8'));
  } catch {
    return null;
  }
}

function roundTripStats(json) {
  if (!json || !Array.isArray(json.recent) || json.recent.length === 0) { return null; }
  const iters = json.recent.map(r => r.signals?.iterations ?? 0).sort((a, b) => a - b);
  const calls = json.recent.map(r => r.signals?.toolCalls ?? 0);
  const totalIters = iters.reduce((a, b) => a + b, 0);
  const totalCalls = calls.reduce((a, b) => a + b, 0);
  const n = iters.length;
  return {
    turns: n,
    totalIterations: totalIters,
    totalToolCalls: totalCalls,
    iterationsPerTurn: {
      mean: totalIters / n,
      median: percentile(iters, 50),
      p75: percentile(iters, 75),
      p90: percentile(iters, 90),
      max: iters[n - 1],
    },
    toolCallsPerTurn: totalCalls / n,
    toolCallsPerIteration: totalIters > 0 ? totalCalls / totalIters : 0,
    byOutcome: json.byOutcome,
  };
}

function main() {
  const asJson = process.argv.includes('--json');
  const { tools, countTokens, system, modes, gate } = loadBuild();

  const schemas = tools.createToolSchemas();
  const rows = schemas.map(t => {
    const json = JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters });
    return { name: t.name, chars: json.length, tokens: countTokens(json) };
  }).sort((a, b) => b.tokens - a.tokens);

  const totalTokens = countTokens(JSON.stringify(schemas));
  const totalChars = JSON.stringify(schemas).length;
  const promptTokens = countTokens(staticSystemPrompt(system, modes, schemas.map(t => t.name)));

  // What lazy schema loading would send instead: the core domains plus the
  // load_tool_schemas meta-tool. Everything else is advertised by name only.
  const schemaGate = new gate.SchemaGate(gate.CORE_DOMAINS);
  const lazyTools = [...schemaGate.advertised(schemas), gate.LOAD_TOOL_SCHEMAS_TOOL];
  const lazyTokens = countTokens(JSON.stringify(lazyTools));
  const deferred = schemas.filter(t => !schemaGate.isAdvertised(t.name));
  const deferredTokens = countTokens(JSON.stringify(deferred));
  const lazy = {
    advertisedTools: lazyTools.length,
    coreSchemaTokens: lazyTokens,
    deferredToolCount: deferred.length,
    deferredSchemaTokens: deferredTokens,
    savingPerRequest: totalTokens - lazyTokens,
    savingPercent: totalTokens > 0 ? ((totalTokens - lazyTokens) / totalTokens) * 100 : 0,
    coreToPromptRatio: promptTokens > 0 ? lazyTokens / promptTokens : null,
    deferredByDomain: schemaGate.deferredCatalogue(schemas),
  };

  const outcomes = readOutcomes();
  const stats = roundTripStats(outcomes);

  const report = {
    toolCount: schemas.length,
    schemaTokensPerRequest: totalTokens,
    schemaCharsPerRequest: totalChars,
    staticSystemPromptTokens: promptTokens,
    schemaToPromptRatio: promptTokens > 0 ? totalTokens / promptTokens : null,
    perTool: rows,
    lazy,
    roundTrips: stats,
    projection: stats ? {
      schemaTokensPerTurnMean: stats.iterationsPerTurn.mean * totalTokens,
      schemaTokensPerTurnMedian: stats.iterationsPerTurn.median * totalTokens,
      schemaTokensPerTurnP90: stats.iterationsPerTurn.p90 * totalTokens,
      lazySchemaTokensPerTurnMean: stats.iterationsPerTurn.mean * lazyTokens,
      lazySchemaTokensPerTurnMedian: stats.iterationsPerTurn.median * lazyTokens,
      lazySavingPerTurnMean: stats.iterationsPerTurn.mean * (totalTokens - lazyTokens),
      lazySavingPerTurnMedian: stats.iterationsPerTurn.median * (totalTokens - lazyTokens),
    } : null,
  };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const pad = (s, w) => String(s).padEnd(w);
  const lpad = (s, w) => String(s).padStart(w);

  console.log('ADO Code — tool schema budget');
  console.log('='.repeat(64));
  console.log(`tools advertised per request : ${report.toolCount}`);
  console.log(`schema payload               : ${report.schemaCharsPerRequest} chars`);
  console.log(`schema tokens per request    : ${report.schemaTokensPerRequest}`);
  console.log(`static system prompt tokens  : ${report.staticSystemPromptTokens}`);
  if (report.schemaToPromptRatio !== null) {
    console.log(`schema : static prompt       : ${report.schemaToPromptRatio.toFixed(2)}x`);
  }
  console.log('');
  console.log(`${pad('tool', 32)}${lpad('tokens', 9)}${lpad('chars', 9)}`);
  for (const r of rows) {
    console.log(`${pad(r.name, 32)}${lpad(r.tokens, 9)}${lpad(r.chars, 9)}`);
  }

  console.log('');
  console.log('Lazy schema loading (adoCode.tools.lazySchemas)');
  console.log('='.repeat(64));
  console.log(`advertised in full           : ${lazy.advertisedTools} tool(s) — ${lazy.coreSchemaTokens} tokens`);
  console.log(`deferred (name only)         : ${lazy.deferredToolCount} tool(s) — ${lazy.deferredSchemaTokens} tokens withheld`);
  console.log(`saving per request           : ${lazy.savingPerRequest} tokens (${lazy.savingPercent.toFixed(1)}%)`);
  if (lazy.coreToPromptRatio !== null) {
    console.log(`core schema : static prompt  : ${lazy.coreToPromptRatio.toFixed(2)}x`);
  }
  console.log(`deferred by domain           : ${Object.entries(lazy.deferredByDomain).map(([d, names]) => d + '(' + names.length + ')').join(' ')}`);
  console.log('');
  console.log('Round-trips (from .ado-code/metrics/turn-outcomes.json)');
  console.log('='.repeat(64));
  if (!stats) {
    console.log('no outcome data — run some turns first');
  } else {
    console.log(`turns recorded               : ${stats.turns}`);
    console.log(`total model round-trips      : ${stats.totalIterations}`);
    console.log(`total tool calls             : ${stats.totalToolCalls}`);
    console.log(`round-trips / turn           : mean ${stats.iterationsPerTurn.mean.toFixed(1)}  median ${stats.iterationsPerTurn.median}  p75 ${stats.iterationsPerTurn.p75}  p90 ${stats.iterationsPerTurn.p90}  max ${stats.iterationsPerTurn.max}`);
    console.log(`tool calls / turn            : ${stats.toolCallsPerTurn.toFixed(1)}`);
    console.log(`tool calls / round-trip      : ${stats.toolCallsPerIteration.toFixed(2)}`);
    console.log(`outcomes                     : ${JSON.stringify(stats.byOutcome)}`);
    console.log('');
    console.log('Projection — schema tokens paid per turn');
    console.log('='.repeat(64));
    console.log(`mean turn  (${stats.iterationsPerTurn.mean.toFixed(1)} rt) : ${Math.round(report.projection.schemaTokensPerTurnMean).toLocaleString()} tokens`);
    console.log(`median turn (${stats.iterationsPerTurn.median} rt)  : ${Math.round(report.projection.schemaTokensPerTurnMedian).toLocaleString()} tokens`);
    console.log(`p90 turn   (${stats.iterationsPerTurn.p90} rt)  : ${Math.round(report.projection.schemaTokensPerTurnP90).toLocaleString()} tokens`);
    console.log('');
    console.log('Projection with lazy schemas');
    console.log('='.repeat(64));
    console.log(`mean turn schema tokens      : ${Math.round(report.projection.lazySchemaTokensPerTurnMean).toLocaleString()} (saves ${Math.round(report.projection.lazySavingPerTurnMean).toLocaleString()})`);
    console.log(`median turn schema tokens    : ${Math.round(report.projection.lazySchemaTokensPerTurnMedian).toLocaleString()} (saves ${Math.round(report.projection.lazySavingPerTurnMedian).toLocaleString()})`);
  }
}

main();
