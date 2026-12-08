/**
 * Tests for the stage-proposal MCP tool surface: one tool per staged-intent
 * kind, each schema-validating its input at the tool-call boundary and
 * delegating to the exact same `stageIntent` chokepoint the human-facing
 * POST /staged-intents route writes through — no parallel validation path.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../db/db.js', async () => {
  const { setupTestDb } = await import('../../../test/helpers/setupTestDb.js');
  return { db: setupTestDb() };
});

// Every taskId referenced across these tests is a fixture, not a real board
// task — stub the backend so stage-time task-reference validation (see
// validateAndNormalizeTaskReferences) resolves it rather than rejecting.
vi.mock('../../tasks/TaskBackend', () => ({
  getTaskBackend: vi.fn(() => ({
    type: 'notion',
    fetchTaskPage: vi.fn().mockResolvedValue('## Summary\nok'),
  })),
}));

import { db } from '../../db/db';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerStageProposalTools } from './stageProposalTools';
import {
  CODE_INTENT_KINDS,
  INVESTIGATE_INTENT_KINDS,
} from '../../planning/planningIntentKinds';
import {
  getStagedIntent,
  listStagedIntentsByGroup,
  insertSession,
} from '../../db/queries';
import {
  gateContributionDecisionSchema,
  gateContributionItemInputSchema,
} from './schemas';
import { GATE_ITEM_TIER_SELECTION_GUIDANCE } from '../../gate/gateItemClassificationGuidance';

const SESSION_ID = 'session-1';
const PROJECT_ID = 'proj-1';

async function connectedClient(kinds?: readonly string[]): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const server = new McpServer({ name: 'test', version: '1.0.0' });
  registerStageProposalTools(server, {
    sessionId: SESSION_ID,
    projectId: PROJECT_ID,
    kinds,
  });
  const [serverTransport, clientTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function parseIntentResult(result: {
  content: Array<{ type: string; text?: string }>;
}): Record<string, unknown> {
  const text = result.content[0]?.text;
  if (typeof text !== 'string') throw new Error('expected text content');
  return JSON.parse(text) as Record<string, unknown>;
}

beforeEach(() => {
  db.prepare('DELETE FROM staged_intent').run();
  db.prepare('DELETE FROM staged_intent_group').run();
});

describe('stage-proposal MCP tools — registration', () => {
  it('registers exactly the 22 stage-proposal tool names', async () => {
    const { client, close } = await connectedClient();
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        'arch.createUnit',
        'arch.supersedeUnit',
        'arch.updateUnit',
        'decision.pickOne',
        'gate.accrete',
        'intent.withdraw',
        'journal.setState',
        'notion.pageEdit',
        'ops.prIntent',
        'planning.noOp',
        'report.file',
        'review.dispute',
        'seed.stage',
        'session.requestCapability',
        'task.create',
        'task.patchBodySection',
        'task.setDependsOn',
        'task.setProperties',
        'task.setStatus',
        'task.setType',
        'task.updateBody',
        'test.override',
        'test.request',
      ].sort(),
    );
    await close();
  });

  it('a standard/review (code) session, scoped to CODE_INTENT_KINDS, registers exactly review.dispute and test.request — task.setStatus, arch.createUnit, and journal.setState are absent', async () => {
    const { client, close } = await connectedClient(CODE_INTENT_KINDS);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([...CODE_INTENT_KINDS].sort());
    expect(names).not.toContain('task.setStatus');
    expect(names).not.toContain('arch.createUnit');
    expect(names).not.toContain('journal.setState');
    await close();
  });

  it('notion.pageEdit stages a notion.pageEdit intent carrying page_id/content_updates', async () => {
    const { client, close } = await connectedClient();
    const result = await client.callTool({
      name: 'notion.pageEdit',
      arguments: {
        payload: {
          page_id: 'page-1',
          content_updates: [{ old_str: 'old', new_str: 'new' }],
        },
      },
    });
    const intent = parseIntentResult(
      result as { content: Array<{ type: string; text?: string }> },
    );
    expect(intent.kind).toBe('notion.pageEdit');
    expect(intent.projectId).toBe(PROJECT_ID);
    expect(intent.sessionId).toBe(SESSION_ID);
    expect(getStagedIntent(intent.id as string)).toBeTruthy();
    await close();
  });

  it('registers only the kinds passed in the optional kinds filter', async () => {
    const { client, close } = await connectedClient([
      'task.setStatus',
      'task.create',
    ]);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ['task.create', 'task.setStatus'].sort(),
    );
    await close();
  });
});

describe('stage-proposal MCP tools — delegation', () => {
  it('task.create stages a task.create intent scoped to the session/project', async () => {
    const { client, close } = await connectedClient();
    const result = await client.callTool({
      name: 'task.create',
      arguments: { payload: { title: 'New task', priority: '🔴 High' } },
    });
    const intent = parseIntentResult(
      result as { content: Array<{ type: string; text?: string }> },
    );
    expect(intent.kind).toBe('task.create');
    expect(intent.projectId).toBe(PROJECT_ID);
    expect(intent.sessionId).toBe(SESSION_ID);
    expect(getStagedIntent(intent.id as string)).toBeTruthy();
    await close();
  });

  it('task.create rejects a payload with no priority, naming the accepted values', async () => {
    const { client, close } = await connectedClient();
    const result = (await client.callTool({
      name: 'task.create',
      arguments: { payload: { title: 'New task' } },
    })) as {
      isError?: boolean;
      content: Array<{ type: string; text?: string }>;
    };
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? '';
    expect(text).toMatch(/priority/);
    expect(text).toMatch(/🔴 High/);
    expect(text).toMatch(/🟡 Medium/);
    expect(text).toMatch(/🟢 Low/);
    await close();
  });

  it("task.create rejects a priority outside the board's option set", async () => {
    const { client, close } = await connectedClient();
    const result = (await client.callTool({
      name: 'task.create',
      arguments: { payload: { title: 'New task', priority: 'P1' } },
    })) as {
      isError?: boolean;
      content: Array<{ type: string; text?: string }>;
    };
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? '';
    expect(text).toMatch(/priority/);
    expect(text).toMatch(/🔴 High/);
    await close();
  });

  it('journal.setState forwards standDownReason into the staged intent payload on a transition to blocked', async () => {
    const { client, close } = await connectedClient();
    const result = await client.callTool({
      name: 'journal.setState',
      arguments: {
        payload: {
          taskId: 't-1',
          state: 'blocked',
          standDownReason:
            'No sanctioned capability request could unblock this task.',
        },
      },
    });
    const intent = parseIntentResult(
      result as { content: Array<{ type: string; text?: string }> },
    );
    expect(intent.kind).toBe('journal.setState');
    const stored = getStagedIntent(intent.id as string);
    expect(stored).toBeTruthy();
    expect(JSON.parse(stored!.payload as string).standDownReason).toBe(
      'No sanctioned capability request could unblock this task.',
    );
    await close();
  });

  it('task.setDependsOn threads groupId so correlated intents commit atomically', async () => {
    const { client, close } = await connectedClient();
    const createResult = await client.callTool({
      name: 'task.updateBody',
      arguments: {
        payload: {
          taskId: 't-1',
          sections: {
            summary: 's',
            dependencies: [],
            context: [],
            automatedCriteria: [],
            manualCriteria: [],
          },
        },
        groupId: 'group-1',
      },
    });
    const dependsResult = await client.callTool({
      name: 'task.setDependsOn',
      arguments: {
        payload: { taskId: 't-1', dependsOn: [] },
        groupId: 'group-1',
      },
    });
    const created = parseIntentResult(
      createResult as { content: Array<{ type: string; text?: string }> },
    );
    const depends = parseIntentResult(
      dependsResult as { content: Array<{ type: string; text?: string }> },
    );
    expect(created.groupId).toBe('group-1');
    expect(depends.groupId).toBe('group-1');
    const grouped = listStagedIntentsByGroup('group-1');
    expect(grouped.map((r) => r.id).sort()).toEqual(
      [created.id, depends.id].sort(),
    );
    await close();
  });

  it('decision.pickOne rejects a group (a question stages no write) via the command layer', async () => {
    const { client, close } = await connectedClient();
    const result = await client.callTool({
      name: 'decision.pickOne',
      arguments: {
        payload: {
          prompt: 'Which approach?',
          options: [
            { label: 'A', description: 'first option' },
            { label: 'B', description: 'second option' },
          ],
          allowFreeForm: false,
        },
        groupId: 'group-1',
        decisionProposal: 'a substantive reason this needs a decision',
      },
    });
    expect((result as { isError?: boolean }).isError).toBe(true);
    await close();
  });

  it('decision.pickOne threads investigation separately from decisionProposal', async () => {
    const { client, close } = await connectedClient();
    const result = await client.callTool({
      name: 'decision.pickOne',
      arguments: {
        payload: {
          prompt: 'Which approach?',
          options: [
            { label: 'A', description: 'first option' },
            { label: 'B', description: 'second option' },
          ],
          allowFreeForm: false,
        },
        decisionProposal: 'Recommend A — it keeps memory flat under load.',
        investigation: 'Evidence: reader.ts:12-40, queries.ts:88.',
      },
    });
    const intent = parseIntentResult(
      result as { content: Array<{ type: string; text?: string }> },
    );
    expect(intent.decisionProposal).toBe(
      'Recommend A — it keeps memory flat under load.',
    );
    expect(intent.investigation).toBe(
      'Evidence: reader.ts:12-40, queries.ts:88.',
    );

    const row = getStagedIntent(intent.id as string)!;
    expect(row.investigation).toBe('Evidence: reader.ts:12-40, queries.ts:88.');
    await close();
  });
});

describe('stage-proposal MCP tools — schema validation', () => {
  it('task.updateBody rejects an incomplete TaskBodySections set', async () => {
    const { client, close } = await connectedClient();
    const result = await client.callTool({
      name: 'task.updateBody',
      arguments: {
        payload: {
          taskId: 't-1',
          sections: { summary: 'missing everything else' },
        },
      },
    });
    expect((result as { isError?: boolean }).isError).toBe(true);
    await close();
  });

  it('task.updateBody accepts a complete TaskBodySections set', async () => {
    const { client, close } = await connectedClient();
    const result = await client.callTool({
      name: 'task.updateBody',
      arguments: {
        payload: {
          taskId: 't-1',
          sections: {
            summary: 'a summary',
            dependencies: [],
            context: [{ type: 'paragraph', text: 'hello' }],
            automatedCriteria: ['test 1'],
            manualCriteria: ['verify 1'],
          },
        },
      },
    });
    const intent = parseIntentResult(
      result as { content: Array<{ type: string; text?: string }> },
    );
    expect(intent.kind).toBe('task.updateBody');
    await close();
  });

  it('task.setStatus rejects an invalid status enum value', async () => {
    const { client, close } = await connectedClient();
    const result = await client.callTool({
      name: 'task.setStatus',
      arguments: { payload: { taskId: 't-1', status: 'Not-A-Status' } },
    });
    expect((result as { isError?: boolean }).isError).toBe(true);
    await close();
  });

  it('task.setStatus rejects a groomingGate.triage.proposedVerdict outside the TriageVerdict taxonomy', async () => {
    const { client, close } = await connectedClient();
    const result = (await client.callTool({
      name: 'task.setStatus',
      arguments: {
        payload: {
          taskId: 't-1',
          status: 'Ready',
          groomingGate: {
            triage: {
              proposedVerdict: 'Ready',
              hasOpenQuestionsHeading: true,
            },
          },
        },
      },
    })) as {
      isError?: boolean;
      content: Array<{ type: string; text?: string }>;
    };
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? '';
    expect(text).toMatch(/proposedVerdict/);
    expect(text).toMatch(/clean/);
    expect(text).toMatch(/blocked/);
    expect(text).toMatch(/needs-attention/);
    expect(db.prepare('SELECT COUNT(*) as n FROM staged_intent').get()).toEqual(
      { n: 0 },
    );
    await close();
  });

  it.each(['clean', 'blocked', 'needs-attention'] as const)(
    'task.setStatus accepts a groomingGate.triage.proposedVerdict of %s',
    async (proposedVerdict) => {
      const { client, close } = await connectedClient();
      const result = await client.callTool({
        name: 'task.setStatus',
        arguments: {
          payload: {
            taskId: 't-1',
            status: 'Ready',
            groomingGate: {
              triage: {
                proposedVerdict,
                hasOpenQuestionsHeading: true,
              },
            },
          },
          groupId: 'group-1',
        },
      });
      expect((result as { isError?: boolean }).isError).toBeFalsy();
      const intent = parseIntentResult(
        result as { content: Array<{ type: string; text?: string }> },
      );
      expect(intent.kind).toBe('task.setStatus');
      await close();
    },
  );

  it('task.create accepts an optional body and stages it verbatim in the payload', async () => {
    const { client, close } = await connectedClient();
    const body = '## Summary\nDo the thing.';
    const result = await client.callTool({
      name: 'task.create',
      arguments: {
        payload: { title: 'New task', body, priority: '🟡 Medium' },
      },
    });
    const intent = parseIntentResult(
      result as { content: Array<{ type: string; text?: string }> },
    );
    expect(intent.kind).toBe('task.create');
    expect((intent.payload as { body?: string }).body).toBe(body);
    await close();
  });

  it('task.create tool description no longer directs callers to task.updateBody for a new task', async () => {
    const { client, close } = await connectedClient();
    const { tools } = await client.listTools();
    const createTool = tools.find((t) => t.name === 'task.create');
    expect(createTool?.description).toBeDefined();
    expect(createTool!.description).not.toMatch(
      /set separately via task\.updateBody/i,
    );
    await close();
  });

  it('test.override tool description states testIds must be exact per-test ids, not module or file names', async () => {
    const { client, close } = await connectedClient();
    const { tools } = await client.listTools();
    const overrideTool = tools.find((t) => t.name === 'test.override');
    expect(overrideTool?.description).toMatch(/exact per-test ids/i);
    expect(overrideTool?.description).toMatch(/never module or file names/i);
    await close();
  });

  it('task.setType stages a task.setType intent carrying taskId/type', async () => {
    const { client, close } = await connectedClient();
    const result = await client.callTool({
      name: 'task.setType',
      arguments: { payload: { taskId: 't-1', type: '📐 Design' } },
    });
    const intent = parseIntentResult(
      result as { content: Array<{ type: string; text?: string }> },
    );
    expect(intent.kind).toBe('task.setType');
    expect(getStagedIntent(intent.id as string)).toBeTruthy();
    await close();
  });

  it('task.setType rejects a Type outside the closed vocabulary task.create validates against', async () => {
    const { client, close } = await connectedClient();
    const result = await client.callTool({
      name: 'task.setType',
      arguments: { payload: { taskId: 't-1', type: 'Not-A-Type' } },
    });
    expect((result as { isError?: boolean }).isError).toBe(true);
    await close();
  });

  it('the task.setProperties tool description no longer claims Type has its own registered tool while none exists — it does now', async () => {
    const { client, close } = await connectedClient();
    const { tools } = await client.listTools();
    const setPropertiesTool = tools.find(
      (t) => t.name === 'task.setProperties',
    );
    const setTypeTool = tools.find((t) => t.name === 'task.setType');
    expect(setPropertiesTool?.description).toBeDefined();
    expect(setTypeTool).toBeDefined();
    expect(setPropertiesTool!.description).toMatch(/Type have their own tools/);
    await close();
  });

  it('gate.accrete rejects an invalid classification enum value', async () => {
    const { client, close } = await connectedClient();
    const result = await client.callTool({
      name: 'gate.accrete',
      arguments: {
        payload: {
          sourceTask: {
            id: 't-1',
            title: 'Task',
            project: 'proj-1',
            milestone: 'm-1',
          },
          items: [{ text: 'an item' }],
          classification: 'not-a-real-tier',
        },
      },
    });
    expect((result as { isError?: boolean }).isError).toBe(true);
    await close();
  });

  it("intent.withdraw moves this session's own staged intent to a terminal withdrawn state", async () => {
    const { client, close } = await connectedClient();
    const created = await client.callTool({
      name: 'task.create',
      arguments: {
        payload: { title: 'A mistaken proposal', priority: '🟢 Low' },
      },
    });
    const intent = parseIntentResult(
      created as { content: Array<{ type: string; text?: string }> },
    );

    const result = await client.callTool({
      name: 'intent.withdraw',
      arguments: {
        payload: {
          intentId: intent.id,
          reason: 'staged against the wrong task by mistake',
        },
      },
    });
    expect((result as { isError?: boolean }).isError).toBeFalsy();
    const withdrawn = parseIntentResult(
      result as { content: Array<{ type: string; text?: string }> },
    );
    expect(withdrawn.state).toBe('withdrawn');
    expect(withdrawn.dispositionReason).toBe(
      'staged against the wrong task by mistake',
    );

    const stored = getStagedIntent(intent.id as string);
    expect(stored?.state).toBe('withdrawn');
    await close();
  });

  it("intent.withdraw rejects withdrawing another session's intent", async () => {
    const { client, close } = await connectedClient();
    const created = await client.callTool({
      name: 'task.create',
      arguments: {
        payload: { title: "Someone else's proposal", priority: '🔴 High' },
      },
    });
    const intent = parseIntentResult(
      created as { content: Array<{ type: string; text?: string }> },
    );

    // registerStageProposalTools is scoped per-connection to a fixed
    // ctx.sessionId — simulate a different staging session by mutating the
    // stored row's session_id directly, rather than this connection's own.
    db.prepare('UPDATE staged_intent SET session_id = ? WHERE id = ?').run(
      'a-different-session',
      intent.id,
    );

    const result = await client.callTool({
      name: 'intent.withdraw',
      arguments: {
        payload: { intentId: intent.id, reason: 'not mine to withdraw' },
      },
    });
    expect((result as { isError?: boolean }).isError).toBe(true);
    await close();
  });
});

describe('stage-proposal MCP tools — envelope fields misplaced inside payload', () => {
  const SAMPLE_GROOM_PROPOSAL = {
    achieves: 'Flips the task to Ready.',
    openQuestions: 'None.',
    automatedTests: 'Existing suite covers it.',
    manualVerification: 'n/a',
    operationalSeed: 'n/a',
  };

  it('rejects a groomProposal nested inside payload, naming the key and where it belongs', async () => {
    const { client, close } = await connectedClient();
    const result = (await client.callTool({
      name: 'task.setStatus',
      arguments: {
        payload: {
          taskId: 't-1',
          status: 'Ready',
          groomProposal: SAMPLE_GROOM_PROPOSAL,
        },
      },
    })) as {
      isError?: boolean;
      content: Array<{ type: string; text?: string }>;
    };
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? '';
    expect(text).toMatch(/groomProposal/);
    expect(text).toMatch(/alongside payload/);
    expect(db.prepare('SELECT COUNT(*) as n FROM staged_intent').get()).toEqual(
      { n: 0 },
    );
    await close();
  });

  it.each(['decisionProposal', 'investigation', 'groupId', 'supersedes'])(
    'rejects %s nested inside payload the same way',
    async (envelopeField) => {
      const { client, close } = await connectedClient();
      const result = (await client.callTool({
        name: 'task.setStatus',
        arguments: {
          payload: {
            taskId: 't-1',
            status: 'Ready',
            [envelopeField]: 'should have been a sibling of payload',
          },
        },
      })) as {
        isError?: boolean;
        content: Array<{ type: string; text?: string }>;
      };
      expect(result.isError).toBe(true);
      const text = result.content[0]?.text ?? '';
      expect(text).toMatch(new RegExp(envelopeField));
      expect(text).toMatch(/alongside payload/);
      await close();
    },
  );

  it('stages exactly as before when groomProposal is passed as a sibling of payload', async () => {
    const { client, close } = await connectedClient();
    const result = await client.callTool({
      name: 'task.setStatus',
      arguments: {
        payload: { taskId: 't-1', status: 'Ready' },
        groomProposal: SAMPLE_GROOM_PROPOSAL,
        groupId: 'group-1',
      },
    });
    const intent = parseIntentResult(
      result as { content: Array<{ type: string; text?: string }> },
    );
    expect(intent.groomProposal).toEqual(SAMPLE_GROOM_PROPOSAL);
    const stored = getStagedIntent(intent.id as string);
    expect(
      stored?.groom_proposal ? JSON.parse(stored.groom_proposal) : null,
    ).toEqual(SAMPLE_GROOM_PROPOSAL);
    await close();
  });

  it('still fails with the existing error when a required payload field is missing', async () => {
    const { client, close } = await connectedClient();
    const result = await client.callTool({
      name: 'gate.accrete',
      arguments: {
        payload: {
          items: [{ text: 'an item' }],
          classification: 'Read-Only',
        },
      },
    });
    expect((result as { isError?: boolean }).isError).toBe(true);
    const text =
      (result as { content: Array<{ type: string; text?: string }> }).content[0]
        ?.text ?? '';
    expect(text).toMatch(/sourceTask/);
    await close();
  });

  it('rejects an unrecognized key inside payload that is not an envelope field', async () => {
    const { client, close } = await connectedClient();
    const result = (await client.callTool({
      name: 'task.setDependsOn',
      arguments: {
        payload: { taskId: 't-1', dependsOn: [], triage: 'clean' },
      },
    })) as {
      isError?: boolean;
      content: Array<{ type: string; text?: string }>;
    };
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text ?? '').toMatch(/triage/);
    await close();
  });

  it('every tool registered through envelope() rejects an unknown payload key', async () => {
    const ENVELOPE_TOOL_PAYLOADS: Record<string, Record<string, unknown>> = {
      'task.create': { title: 'New task', priority: '🔴 High' },
      'task.setStatus': { taskId: 't-1', status: 'Ready' },
      'task.setDependsOn': { taskId: 't-1', dependsOn: [] },
      'task.updateBody': {
        taskId: 't-1',
        sections: {
          summary: 's',
          dependencies: [],
          context: [],
          automatedCriteria: [],
          manualCriteria: [],
        },
      },
      'task.setProperties': { taskId: 't-1', patch: {} },
      'task.setType': { taskId: 't-1', type: '📐 Design' },
      'gate.accrete': {
        sourceTask: { id: 't-1', title: 'Task', project: 'p', milestone: 'm' },
        items: [{ text: 'an item' }],
        classification: 'Read-Only',
      },
      'seed.stage': {
        sourceTask: { id: 't-1', title: 'Task', project: 'p', milestone: 'm' },
        seeds: [{ spec: 'a seed' }],
        decision: 'seeds',
      },
      'arch.createUnit': {
        title: 'A unit',
        metadata: { kind: 'subsystem', topic: 't', regions: [] },
        body: 'body',
      },
      'arch.updateUnit': { unitId: 'u-1', baseVersion: 1 },
      'arch.supersedeUnit': {
        unitId: 'u-1',
        baseVersion: 1,
        replacement: {
          title: 'A unit',
          metadata: { kind: 'subsystem', topic: 't', regions: [] },
          body: 'body',
        },
      },
      'decision.pickOne': {
        prompt: 'Which?',
        options: [{ label: 'A', description: 'a' }],
        allowFreeForm: false,
      },
      'journal.setState': { taskId: 't-1', state: 'pending' },
      'session.requestCapability': {
        capability: 'x',
        plan: 'y',
        evidence: 'z',
      },
      'planning.noOp': { taskId: 't-1', reason: 'nothing to do' },
    };

    const { client, close } = await connectedClient();
    for (const [name, payload] of Object.entries(ENVELOPE_TOOL_PAYLOADS)) {
      const result = (await client.callTool({
        name,
        arguments: { payload: { ...payload, bogusExtraKey: 'nope' } },
      })) as {
        isError?: boolean;
        content: Array<{ type: string; text?: string }>;
      };
      expect(
        result.isError,
        `${name} should reject an unknown payload key`,
      ).toBe(true);
      expect(result.content[0]?.text ?? '').toMatch(/bogusExtraKey/);
    }
    await close();
  });
});

describe('gate.accrete — classification tier guidance', () => {
  const REAL_TIERS = ['Read-Only', 'Prod-Mutating', 'Human-Observation'];

  it('the batch-level classification field exposes a non-empty description naming all three real tiers', () => {
    const description = gateContributionDecisionSchema.description;
    expect(description).toBeTruthy();
    for (const tier of REAL_TIERS) {
      expect(description).toContain(tier);
    }
  });

  it('the per-item classification field exposes the same tier guidance', () => {
    const description =
      gateContributionItemInputSchema.shape.classification.description;
    expect(description).toBeTruthy();
    for (const tier of REAL_TIERS) {
      expect(description).toContain(tier);
    }
  });

  it('the tier guidance states the live-session-vs-human-observation distinction', () => {
    const description = gateContributionDecisionSchema.description ?? '';
    expect(description).toMatch(/live dispatched session/);
    expect(description).toMatch(/not Human-Observation/);
    expect(description).toMatch(/session_events/);
  });

  it('the gate.accrete tool description carries the tier-selection guidance', async () => {
    const { client, close } = await connectedClient();
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'gate.accrete');
    expect(tool?.description).toContain(GATE_ITEM_TIER_SELECTION_GUIDANCE);
    await close();
  });

  it('the schema field description and the tool description are sourced from the same shared constant (no drift)', async () => {
    const { client, close } = await connectedClient();
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'gate.accrete');

    expect(gateContributionDecisionSchema.description).toContain(
      GATE_ITEM_TIER_SELECTION_GUIDANCE,
    );
    expect(
      gateContributionItemInputSchema.shape.classification.description,
    ).toContain(GATE_ITEM_TIER_SELECTION_GUIDANCE);
    expect(tool?.description).toContain(GATE_ITEM_TIER_SELECTION_GUIDANCE);
    await close();
  });
});

describe('planning.noOp — grouped no-op from an operator-concluded session', () => {
  function seed(sessionType: string, taskId: string) {
    db.prepare('DELETE FROM sessions').run();
    insertSession({
      session_id: SESSION_ID,
      task_id: taskId,
      task_url: null,
      project_context_url: null,
      status: 'idle',
      started_at: 0,
      session_type: sessionType as never,
    });
  }

  async function callNoOp(groupId?: string, extra: object = {}) {
    const { client, close } = await connectedClient();
    const result = (await client.callTool({
      name: 'planning.noOp',
      arguments: {
        payload: { taskId: 't-1', reason: 'already satisfied', ...extra },
        ...(groupId ? { groupId } : {}),
      },
    })) as {
      isError?: boolean;
      content: Array<{ type: string; text?: string }>;
    };
    await close();
    return result;
  }

  function rowCount(): number {
    return (
      db.prepare('SELECT COUNT(*) AS n FROM staged_intent').get() as {
        n: number;
      }
    ).n;
  }

  it.each([
    ['standard', 't-1'],
    ['ops', 't-1'],
  ])(
    'rejects a grouped no-op from a %s session and stages nothing',
    async (type, taskId) => {
      seed(type, taskId);
      const result = await callNoOp('noop-grp');
      expect(result.isError).toBe(true);
      const text = result.content[0]?.text ?? '';
      expect(text).toMatch(/groupId/);
      expect(text).toMatch(/Approve/);
      expect(rowCount()).toBe(0);
    },
  );

  it.each(['design', 'groom'])(
    'still accepts a grouped no-op from a %s session',
    async (type) => {
      seed(type, 't-1');
      const result = await callNoOp(
        'closing-grp',
        type === 'groom' ? { skippedKind: 'task.create' } : {},
      );
      expect(result.isError).toBeFalsy();
      expect(rowCount()).toBe(1);
    },
  );

  it('rejects a groom whole-turn no-op without a blocker', async () => {
    seed('groom', 't-1');
    const result = await callNoOp('closing-grp');
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text ?? '').toMatch(/noop-blocker/);
    expect(rowCount()).toBe(0);
  });

  it('accepts a standalone no-op from a standard session as operator-approvable', async () => {
    seed('standard', 't-1');
    const result = await callNoOp();
    expect(result.isError).toBeFalsy();
    const intent = parseIntentResult(result);
    expect(getStagedIntent(intent.id as string)).toBeTruthy();
    expect(intent.noOpOperatorApprovable).toBe(true);
  });

  it('the tool description no longer claims no operator disposition is required', async () => {
    const { client, close } = await connectedClient();
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'planning.noOp');
    expect(tool?.description).not.toContain(
      'no operator disposition is required',
    );
    await close();
  });
});

describe('task.setDependsOn — investigate-dispatched session subject restriction', () => {
  const GROUP = 'grp-inv';

  function seedSession(taskId: string) {
    db.prepare('DELETE FROM sessions').run();
    insertSession({
      session_id: SESSION_ID,
      task_id: taskId,
      task_url: null,
      project_context_url: null,
      status: 'idle',
      started_at: 0,
      session_type: 'ops' as never,
    });
  }

  async function stageCreate(client: Client): Promise<string> {
    const result = await client.callTool({
      name: 'task.create',
      arguments: {
        payload: { title: 'T', priority: '🔴 High' },
        groupId: GROUP,
      },
    });
    return parseIntentResult(
      result as { content: Array<{ type: string; text?: string }> },
    ).id as string;
  }

  it('stages a placeholder subject depending on another placeholder', async () => {
    seedSession('report-batch:b1');
    const { client, close } = await connectedClient(INVESTIGATE_INTENT_KINDS);
    const a = await stageCreate(client);
    const b = await stageCreate(client);
    const result = (await client.callTool({
      name: 'task.setDependsOn',
      arguments: {
        payload: {
          taskId: `staged-intent:${a}`,
          dependsOn: [`staged-intent:${b}`],
        },
        groupId: GROUP,
      },
    })) as { isError?: boolean };
    expect(result.isError).toBeFalsy();
    await close();
  });

  it('accepts a placeholder subject with a literal existing dependsOn', async () => {
    seedSession('report-batch:b1');
    const { client, close } = await connectedClient(INVESTIGATE_INTENT_KINDS);
    const a = await stageCreate(client);
    const result = (await client.callTool({
      name: 'task.setDependsOn',
      arguments: {
        payload: { taskId: `staged-intent:${a}`, dependsOn: ['task-existing'] },
        groupId: GROUP,
      },
    })) as { isError?: boolean };
    expect(result.isError).toBeFalsy();
    await close();
  });

  it('rejects a literal existing subject and stages nothing', async () => {
    seedSession('report-batch:b1');
    const { client, close } = await connectedClient(INVESTIGATE_INTENT_KINDS);
    await stageCreate(client);
    const before = listStagedIntentsByGroup(GROUP).length;
    const result = (await client.callTool({
      name: 'task.setDependsOn',
      arguments: {
        payload: { taskId: 'task-existing', dependsOn: [] },
        groupId: GROUP,
      },
    })) as { isError?: boolean };
    expect(result.isError).toBe(true);
    expect(listStagedIntentsByGroup(GROUP).length).toBe(before);
    await close();
  });

  it('a non-investigate session can still stage a literal subject', async () => {
    seedSession('t-1');
    const { client, close } = await connectedClient();
    const result = (await client.callTool({
      name: 'task.setDependsOn',
      arguments: {
        payload: { taskId: 't-1', dependsOn: [] },
        groupId: 'group-ops',
      },
    })) as { isError?: boolean };
    expect(result.isError).toBeFalsy();
    await close();
  });
});
