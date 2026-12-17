import type { Session } from './db.ts';
import { decisionKey } from './decision.ts';
import { autoKey, autoStep, type Workflow } from './rpi.ts';

export interface Advance {
  id: string;
  key: string;
  workflow: Workflow;
}

// Watches each task for a real end of its turn, working then idle, after which an rpi phase the board carries on from
// (rpi.ts autoStep) goes on to the next, once per phase of a folder. Not while a phase is outdated, as its rework comes
// first, nor when the task is paused, archived, ended on an error, holds a question or has a draft armed for this end of
// its turn, which you meant to say first. Only ends seen while the board runs count, so a task left at the research
// before is not moved on.
export function phaseAdvance() {
  const last = new Map<string, Session['status']>();

  function observe(all: readonly Session[], pausing: readonly string[], workflowOf: (id: string) => Workflow | null): Advance[] {
    const due: Advance[] = [];
    for (const s of all) {
      const was = last.get(s.id);
      last.set(s.id, s.status);
      if (s.status !== 'idle' || was !== 'working') continue;
      const workflow = workflowOf(s.id);
      if (!workflow || !autoStep(workflow, '/rpi')) continue;
      const key = autoKey(workflow);
      if (s.review.advanced?.includes(key) || Object.keys(s.review.outdated).length) continue;
      if (s.archived || s.interrupted || s.turnError || pausing.includes(s.id) || decisionKey(s) || s.parked.some((p) => p.auto)) continue;
      due.push({ id: s.id, key, workflow });
    }
    for (const id of last.keys()) if (!all.some((s) => s.id === id)) last.delete(id);
    return due;
  }

  return { observe };
}
