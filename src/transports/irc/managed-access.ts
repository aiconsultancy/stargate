import type { IrcConfig } from "../../config";
import type { IrcMessage } from "./protocol";

type Accounts = { humanAccounts: string[]; agentAccounts: string[] };

export type GrantReader = (signal: AbortSignal) => Promise<Accounts>;

/** Serialise reads so a late response cannot restore a revoked account. */
export class ManagedAccess {
  private pending = Promise.resolve();
  private queued = 0;
  private until = 0;
  private accounts: Accounts | undefined;
  public constructor(private readonly read: GrantReader) {}

  private current() {
    return performance.now() < this.until ? this.accounts : undefined;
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

  public refresh(signal: AbortSignal) {
    if (this.queued >= 64 || signal.aborted) {
      return Promise.resolve(false);
    }

    this.queued++;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(6000)]);

    const result = this.pending.then(async () => {
      try {
        deadline.throwIfAborted();
        const accounts = await this.read(deadline);
        deadline.throwIfAborted();
        this.accounts = accounts;
        // Synchronous guards within an operation must also expire on their own.
        this.until = performance.now() + 10_000;

        return true;
      } catch {
        this.accounts = undefined;

        return false;
      } finally {
        this.queued--;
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

    if (
      !tag ||
      !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/u.test(tag) ||
      !(await this.refresh(signal)) ||
      signal.aborted
    ) {
      return;
    }

    const account = tag.toLowerCase();
    const accounts = this.current();

    if (
      accounts?.humanAccounts.includes(account) ||
      accounts?.agentAccounts.includes(account)
    ) {
      accept();
    }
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
