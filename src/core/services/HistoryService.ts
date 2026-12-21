import { Service, ServicePriority } from "../base/Service";
import { EventBus } from "../event/EventBus";

export interface Command {
  label: string;
  apply(): void;
  revert(): void;
}

/**
 * A compound command runs several child commands as a single history entry:
 * one Undo reverts them all in reverse order, one Redo re-applies them in
 * order. Used for agent tasks (one request = one Undo step).
 */
export class CompositeCommand implements Command {
  public readonly label: string;
  public readonly children: Command[];

  public constructor(label: string, children: Command[]) {
    this.label = label;
    this.children = children;
  }

  public apply(): void {
    for (const child of this.children) child.apply();
  }

  public revert(): void {
    for (let i = this.children.length - 1; i >= 0; i--) this.children[i].revert();
  }
}

interface TransactionEntry {
  id: string;
  label: string;
  commands: Command[];
  /** Commands reverted by an undo inside the open transaction, for redo. */
  undone: Command[];
  depth: number;
}

export interface HistoryTransaction {
  /** Stable id (the agent run id). Every command recorded inside carries it. */
  readonly id: string;
  readonly label: string;
}

export class HistoryService extends Service {
  public static readonly NAME = "HistoryService";
  public readonly bus = new EventBus();

  private readonly past: Command[] = [];
  private readonly future: Command[] = [];
  private limit = 200;
  private readonly transactions = new Map<string, TransactionEntry>();
  private activeTransactionId: string | null = null;

  public getName(): string {
    return HistoryService.NAME;
  }

  public getPriority(): ServicePriority {
    return ServicePriority.HISTORY;
  }

  /**
   * Executes a command, applying it immediately. Inside an active transaction
   * the command is *not* pushed as its own entry: it is appended to the
   * transaction's compound command instead, so the whole transaction becomes
   * one Undo step when the transaction closes.
   */
  public execute(command: Command): void {
    command.apply();
    if (this.activeTransactionId) {
      this.recordInTransaction(this.activeTransactionId, command);
      return;
    }
    this.past.push(command);
    if (this.past.length > this.limit) this.past.shift();
    this.future.length = 0;
    this.emit();
  }

  /** Pushes an already-applied command (no apply call). */
  public push(command: Command): void {
    if (this.activeTransactionId) {
      this.recordInTransaction(this.activeTransactionId, command);
      return;
    }
    this.past.push(command);
    if (this.past.length > this.limit) this.past.shift();
    this.future.length = 0;
    this.emit();
  }

  // ---------------------------------------------------------------- transactions

  /** Id of the transaction currently open, or null when none is active. */
  public currentTransactionId(): string | null {
    return this.activeTransactionId;
  }

  public transactionActive(): boolean {
    return this.activeTransactionId !== null;
  }

  public beginTransaction(id: string, label = "AI task"): HistoryTransaction {
    if (this.activeTransactionId === id) {
      // Re-entrant begin for the same run: keep nesting depth so an inner
      // commit()/close pair does not close the outer transaction early.
      const entry = this.transactions.get(id)!;
      entry.depth += 1;
      return { id, label: entry.label };
    }
    if (this.activeTransactionId) {
      // A different transaction is running. Close it first so independent
      // runs never merge into one Undo entry.
      this.commitTransaction(this.activeTransactionId);
    }
    this.transactions.set(id, { id, label, commands: [], undone: [], depth: 1 });
    this.activeTransactionId = id;
    return { id, label };
  }

  /**
   * Closes the transaction and records all commands it collected as one
   * composite history entry. If nothing was recorded, nothing is pushed.
   */
  public commitTransaction(id: string): Command | null {
    const entry = this.transactions.get(id);
    if (!entry) return null;
    entry.depth -= 1;
    if (entry.depth > 0) return null;
    this.transactions.delete(id);
    if (this.activeTransactionId === id) this.activeTransactionId = null;
    if (entry.commands.length === 0) {
      // An undo-only transaction (the agent called `undo`): a redo is still
      // possible, so the future stack is left untouched.
      return null;
    }
    const command =
      entry.commands.length === 1 && entry.commands[0].label.length > 0
        ? // Keep the single child but give it the task label so the UI shows
          // the task name for the one command it contains.
          withLabel(entry.commands[0], entry.label)
        : new CompositeCommand(entry.label, [...entry.commands]);
    this.past.push(command);
    if (this.past.length > this.limit) this.past.shift();
    this.future.length = 0;
    this.emit();
    return command;
  }

  /**
   * Closes a transaction that failed or was cancelled. Commands that already
   * applied stay applied (the project is left consistent) and are recorded as
   * one composite entry so a single Undo still reverts the partial task.
   */
  public rollbackTransaction(id: string): void {
    const entry = this.transactions.get(id);
    if (!entry) return;
    entry.depth = 1;
    this.commitTransaction(id);
  }

  /** Drops a transaction without recording anything (used when nothing applied). */
  public abortTransaction(id: string): void {
    const entry = this.transactions.get(id);
    if (!entry) return;
    entry.depth = 1;
    this.transactions.delete(id);
    if (this.activeTransactionId === id) this.activeTransactionId = null;
  }

  /** Runs `fn` inside a scoped transaction, committing what it recorded. */
  public runInTransaction<T>(id: string, label: string, fn: () => T): T {
    this.beginTransaction(id, label);
    let failed = false;
    try {
      return fn();
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (failed) this.rollbackTransaction(id);
      else this.commitTransaction(id);
    }
  }

  /** Entry for the transaction that is currently open (for tests/UI). */
  public openTransaction(id: string): ReadonlyArray<Command> {
    return [...(this.transactions.get(id)?.commands ?? [])];
  }

  private recordInTransaction(id: string, command: Command): void {
    const entry = this.transactions.get(id);
    if (!entry) return;
    entry.commands.push(command);
    // A new change after an undo inside the task starts a new branch.
    entry.undone.length = 0;
    this.future.length = 0;
    this.emit();
  }

  // ---------------------------------------------------------------- undo / redo

  public undo(): void {
    // Inside an open task transaction, undo reverts the task's own last change
    // first, so the agent's `undo` tool does not reach past the task boundary.
    const entry = this.activeTransactionId ? this.transactions.get(this.activeTransactionId) : undefined;
    if (entry && entry.commands.length > 0) {
      const command = entry.commands.pop()!;
      command.revert();
      entry.undone.push(command);
      this.emit();
      return;
    }
    const command = this.past.pop();
    if (!command) return;
    command.revert();
    this.future.push(command);
    this.emit();
  }

  public redo(): void {
    const entry = this.activeTransactionId ? this.transactions.get(this.activeTransactionId) : undefined;
    if (entry && entry.undone.length > 0) {
      const command = entry.undone.pop()!;
      command.apply();
      entry.commands.push(command);
      this.emit();
      return;
    }
    const command = this.future.pop();
    if (!command) return;
    command.apply();
    this.past.push(command);
    this.emit();
  }

  public canUndo(): boolean {
    const entry = this.activeTransactionId ? this.transactions.get(this.activeTransactionId) : undefined;
    return (entry?.commands.length ?? 0) > 0 || this.past.length > 0;
  }

  public canRedo(): boolean {
    const entry = this.activeTransactionId ? this.transactions.get(this.activeTransactionId) : undefined;
    return (entry?.undone.length ?? 0) > 0 || this.future.length > 0;
  }

  /**
   * Clears undo/redo history (e.g. when a different project is loaded).
   * With `keepTransaction`, an open agent transaction survives so a task
   * that creates a project and then edits it is still a single Undo step.
   */
  public clear(options: { keepTransaction?: boolean } = {}): void {
    this.past.length = 0;
    this.future.length = 0;
    if (!options.keepTransaction) {
      this.transactions.clear();
      this.activeTransactionId = null;
    }
    this.emit();
  }

  public history(): Command[] {
    return [...this.past];
  }

  public setLimit(limit: number): void {
    this.limit = Math.max(1, limit);
  }

  private emit(): void {
    this.bus.emit("history:changed", {
      canUndo: this.canUndo(),
      canRedo: this.canRedo(),
      pastSize: this.past.length,
      futureSize: this.future.length
    });
  }
}

/** Returns a command with a different label, delegating apply/revert. */
function withLabel(command: Command, label: string): Command {
  return {
    label,
    apply: () => command.apply(),
    revert: () => command.revert()
  };
}
