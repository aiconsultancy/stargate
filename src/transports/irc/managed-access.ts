import type { IrcConfig } from "../../config";
import type { IrcMessage } from "./protocol";

type Accounts = { humanAccounts: string[]; agentAccounts: string[] };

export type GrantReader = (signal: AbortSignal) => Promise<Accounts>;

/** Serialise reads so a late response cannot restore a revoked account. */
export class ManagedAccess {
  private pending = Promise.resolve();
  private batch: Promise<boolean> | undefined;
  private readonly waiting = new Map<string, number>();
  private until = 0;
  private accounts: Accounts | undefined;
  public constructor(
    private readonly read: GrantReader,
    private readonly clock = () => performance.now(),
  ) {}

  private current() {
    return this.clock() < this.until ? this.accounts : undefined;
  }

  public bind(config: IrcConfig): IrcConfig {
    const policy = config.fleetPolicy;

    if (!policy?.permissionSource) {
      throw new Error("Missing managed IRC policy");
    }

    const current = () => this.current();
    const own = config.account.toLowerCase();

    return {
      ...config,
      fleetPolicy: {
        ...policy,
        get humanAccounts() {
          return current()?.humanAccounts ?? [];
        },
        get agentAccounts() {
          return current()?.agentAccounts ?? [];
        },
      },
      access: {
        ...config.access,
        get peerCaptains() {
          return (
            current()?.agentAccounts.filter((account) => account !== own) ?? []
          );
        },
      },
    };
  }

  /** Turn and delivery checks always take a new snapshot, outside intake batching. */
  public refresh(signal: AbortSignal) {
    return this.enqueue(signal, false);
  }

  private enqueue(signal: AbortSignal, intake: boolean) {
    if (signal.aborted) {
      return Promise.resolve(false);
    }

    const deadline = AbortSignal.any([signal, AbortSignal.timeout(6000)]);

    const result = this.pending.then(async () => {
      if (intake) {
        // Only messages received before this read begins can share it.
        await Bun.sleep(100);
        this.batch = undefined;
      }

      try {
        deadline.throwIfAborted();
        const accounts = await this.read(deadline);
        deadline.throwIfAborted();
        this.accounts = accounts;
        // Synchronous guards within an operation must also expire on their own.
        this.until = this.clock() + 10_000;

        return true;
      } catch {
        this.accounts = undefined;

        return false;
      }
    });

    this.pending = result.then(() => {});

    return result;
  }

  public async receive(
    message: IrcMessage,
    signal: AbortSignal,
    accept: () => void,
  ) {
    const tag = message.tags.get("account");

    if (!tag || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/u.test(tag) || signal.aborted) {
      return;
    }

    const account = tag.toLowerCase();
    const waiting = this.waiting.get(account) ?? 0;

    // Bound a noisy sender independently of other participants.
    // Reserve capacity for known members even during a flood of unknown accounts.
    if (waiting >= 32 || (this.waiting.size >= 128 && !this.member(account))) {
      return;
    }

    this.waiting.set(account, waiting + 1);
    this.batch ??= this.enqueue(signal, true);

    try {
      if ((await this.batch) && !signal.aborted && this.member(account)) {
        accept();
      }
    } finally {
      const remaining = (this.waiting.get(account) ?? 1) - 1;

      if (remaining > 0) {
        this.waiting.set(account, remaining);
      } else {
        this.waiting.delete(account);
      }
    }
  }

  private member(account: string) {
    const accounts = this.current();

    return (
      accounts?.humanAccounts.includes(account) === true ||
      accounts?.agentAccounts.includes(account)
    );
  }
}

type MessageHandler = (message: IrcMessage, replay: boolean) => void;

export function checkedMessages(
  grants: ManagedAccess | undefined,
  signal: AbortSignal,
  failed: () => void,
) {
  return (accept: MessageHandler): MessageHandler => {
    if (!grants) {
      return accept;
    }

    return (message, replay) => {
      void grants
        .receive(message, signal, () => {
          accept(message, replay);
        })
        .catch(failed);
    };
  };
}
