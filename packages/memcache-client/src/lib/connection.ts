import Net, { Socket } from "net";
import Tls from "tls";
import assert from "assert";

import { MemcacheNode } from "./memcache-node";
import { MemcacheParser, ParserPendingData } from "memcache-parser";
import { MemcacheClient, MetaResult } from "./client";
import cmdActions, { ActionType, CommandAction } from "./cmd-actions";
import defaults from "./defaults";
import {
  CommandContext,
  ResolveCallback,
  RejectCallback,
  QueuedCommandContext,
  ConnectionError,
  PackedData,
} from "../types";

/* eslint-disable no-bitwise,no-magic-numbers,max-params,no-unused-vars */
/* eslint-disable no-console,camelcase,max-statements,no-var */

export const Status = [
  "INIT",
  "CONNECTING",
  "READY",
  "SHUTDOWN",
] as const;

export type Status = (typeof Status)[number];

type QueueError = Error & { cmdTokens?: string[] };

type ConnectingPromise = Promise<unknown | void>;

/** Emitted on the client as "connect-result" once per new connection attempt. */
export type ConnectResultResponse =
  | { type: "connected" }
  | { type: "error"; err: ConnectionError };

export type DangleWaitResponse = {
  type: string;
  socket?: Socket;
  err?: Error;
};
export class MemcacheConnection extends MemcacheParser {
  node: MemcacheNode | undefined;
  client?: MemcacheClient;
  socket: Socket | undefined;
  _cmdQueue: Array<QueuedCommandContext>;
  _id: number;
  _cmdTimeout: number;
  _connectPromise: ConnectingPromise | undefined;
  _status: Status;
  _reset = false;
  private _checkCmdTimer: ReturnType<typeof setTimeout> | undefined;
  private _cmdCheckInterval: number;
  private _lastCheckTime: number | undefined;

  private readonly cmdActionHandlers: Record<ActionType, (cmdTokens: string[]) => void> = {
    OK: (t) => this.cmdAction_OK(t),
    ERROR: (t) => this.cmdAction_ERROR(t),
    RESULT: (t) => this.cmdAction_RESULT(t),
    SINGLE_RESULT: (t) => this.cmdAction_SINGLE_RESULT(t),
    SELF: (t) => this.cmdAction_SELF(t),
  };

  private readonly selfCmdHandlers: Record<string, (cmdTokens: string[]) => void> = {
    VALUE: (t) => this.cmd_VALUE(t),
    VA: (t) => this.cmd_VA(t),
    EN: (t) => this.cmd_EN(t),
    END: (t) => this.cmd_END(t),
  };

  // TODO: still don't know which type client is
  constructor(client: MemcacheClient, node?: MemcacheNode) {
    super(client._logger);
    this.client = client;
    this.node = node;
    this.socket = undefined;
    this._cmdQueue = [];
    this._connectPromise = undefined;
    this._id = client.socketID++;
    this._checkCmdTimer = undefined;
    this._cmdTimeout = (client.options && client.options.cmdTimeout) || defaults.CMD_TIMEOUT_MS;
    assert(this._cmdTimeout > 0, "cmdTimeout must be > 0");
    this._cmdCheckInterval = Math.min(250, Math.ceil(this._cmdTimeout / 4));
    this._cmdCheckInterval = Math.max(50, this._cmdCheckInterval);
    this._status = "INIT";
  }

  waitDangleSocket(socket?: Socket): void {
    if (!socket) return;

    const client = this.client;
    client?.emit("dangle-wait", { type: "wait", socket });

    const dangleWaitTimeout = setTimeout(() => {
      socket.removeAllListeners("error");
      socket.removeAllListeners("connect");
      socket.destroy();
      client?.emit("dangle-wait", { type: "timeout" });
    }, client?.options.dangleSocketWaitTimeout || defaults.DANGLE_SOCKET_WAIT_TIMEOUT);

    socket.once("error", (err) => {
      clearTimeout(dangleWaitTimeout);
      socket.destroy();
      client?.emit("dangle-wait", { type: "error", err });
    });
  }

  connect(server: string): Promise<MemcacheConnection> {
    const serverStringArray = server.split(":");
    const host = serverStringArray[0];
    const port = +serverStringArray[1];

    assert(host, "Must provide server hostname");
    assert(typeof port === "number" && port > 0, "Must provide valid server port");

    let socket: Net.Socket | Tls.TLSSocket;
    if (this.client?.options?.tls !== undefined) {
      // Create a TLS connection
      socket = Tls.connect({
        host: host,
        port: port,
        ...this.client.options.tls,
      });
    } else {
      // Create a regular TCP connection
      socket = Net.createConnection({ host, port });
    }
    this._connectPromise = new Promise((resolve: ResolveCallback, reject: RejectCallback) => {
      this._status = "CONNECTING";

      const selfTimeout = () => {
        if (!((this.client?.options?.connectTimeout ?? 0) > 0)) return undefined;

        return setTimeout(() => {
          socket.removeAllListeners("error");
          socket.removeAllListeners("connect");

          this.client?.emit("timeout", {
            socket,
            keepDangleSocket: this.client.options.keepDangleSocket,
          });

          const err: ConnectionError = new Error("connect timeout");
          err.connecting = true;
          // _shutdown drops this.client, so emit first.
          this._emitConnectResult({ type: "error", err });

          if (this.client?.options.keepDangleSocket) {
            this.waitDangleSocket(socket);
            this._shutdown("connect timeout", true);
          } else {
            this._shutdown("connect timeout");
          }

          reject(err);
        }, this.client?.options.connectTimeout);
      };

      const connTimeout = selfTimeout();

      socket.once("error", (err: ConnectionError) => {
        err.connecting = true;
        this._emitConnectResult({ type: "error", err });
        this._shutdown("connect failed");
        if (connTimeout) {
          clearTimeout(connTimeout);
        }
        reject(err);
      });

      socket.once("connect", () => {
        this.socket = socket;
        this._status = "READY";
        this._connectPromise = undefined;
        socket.removeAllListeners("error");
        this._setupConnection(socket);
        if (connTimeout) {
          clearTimeout(connTimeout);
        }
        this._emitConnectResult({ type: "connected" });
        resolve(this);
      });

      this.socket = socket;
    });

    return this._connectPromise as Promise<MemcacheConnection>;
  }

  private _emitConnectResult(result: ConnectResultResponse): void {
    this.client?.emit("connect-result", result);
  }

  isReady(): boolean {
    return this._status === "READY";
  }

  isConnecting(): boolean {
    return this._status === "CONNECTING";
  }

  isShutdown(): boolean {
    return this._status === "SHUTDOWN";
  }

  getStatusStr(): Status {
    return this._status;
  }

  waitReady(): ConnectingPromise {
    if (this.isConnecting()) {
      assert(this._connectPromise, "MemcacheConnection not pending connect");
      return this._connectPromise;
    } else if (this.isReady()) {
      return Promise.resolve(this);
    } else {
      throw new Error(`MemcacheConnection can't waitReady for status ${this.getStatusStr()}`);
    }
  }

  queueCommand(context: CommandContext): void {
    (context as QueuedCommandContext).queuedTime = Date.now();
    this._startCmdTimeout();
    this._cmdQueue.unshift(context as QueuedCommandContext);
  }

  dequeueCommand(): QueuedCommandContext | undefined {
    if (this.isShutdown()) {
      return undefined;
    }
    return this._cmdQueue.pop();
  }

  peekCommand(): QueuedCommandContext {
    return this._cmdQueue[this._cmdQueue.length - 1];
  }

  processCmd(cmdTokens: string[]): number {
    const action = cmdActions[cmdTokens[0] as CommandAction];
    const handler = action ? this.cmdActionHandlers[action] : undefined;
    if (handler) {
      handler(cmdTokens);
      return cmdTokens.length;
    }
    return this.cmdAction_undefined(cmdTokens) ? cmdTokens.length : 0;
  }

  _processMetaItem(token: string, metadata: MetaResult): void {
    switch (token[0]) {
      case "f":
        metadata.flags = +token.slice(1);
        break;
      case "k":
        metadata.key = token.slice(1);
        break;
      case "h":
        metadata.hasBeenHit = token[1] === "1";
        break;
      case "l":
        metadata.secondsSinceLastAccess = +token.slice(1);
        break;
      case "O":
        metadata.opaqueValue = token.slice(1);
        break;
      case "c":
        metadata.casUniq = token.slice(1);
        break;
      case "t":
        metadata.remainingTtl = +token.slice(1);
        break;
      case "W":
        metadata.wonRecache = true;
        break;
      case "Z":
        metadata.wonRecache = false;
        break;
      case "X":
        metadata.stale = true;
        break;
    }
  }

  _processMetaResult(pending: ParserPendingData): MetaResult {
    const metadata: MetaResult = {};
    for (const token of pending.cmdTokens) {
      this._processMetaItem(token, metadata);
    }
    return metadata;
  }

  receiveResult(pending: ParserPendingData): void {
    if (this.isReady()) {
      const retrieve = this.peekCommand();
      if (pending.cmdTokens[0] === "VA" || pending.cmdTokens[0] === "HD") {
        // search for key in response, which is only set for multi requests. use the pending key otherwise
        const key =
          (retrieve.expectedResponses || 1) === 1
            ? pending.key
            : pending.cmdTokens.find((token) => token.startsWith("k"))?.slice(1) || pending.key;
        // handle meta command responses
        const metadata = this.client?._parseMeta(pending.cmdTokens);
        const dataSize = +pending.cmdTokens[1];
        retrieve.results[key] = {
          type: pending.cmdTokens[0],
          flags: metadata?.flags,
          value:
            dataSize > 0
              ? this.client?._unpackValue({
                  ...pending,
                  flag: metadata?.flags,
                } as unknown as PackedData)
              : undefined,
          ...metadata,
        };
        // for pipelined multi mg, there is no "EN" to tell us when all responses are received
        // instead, we track completion based on the expected number of responses and dequeue when reached
        if (Object.keys(retrieve.results).length >= (retrieve.expectedResponses || 1)) {
          this.dequeueCommand()?.callback();
        }
      } else {
        try {
          retrieve.results[pending.cmdTokens[1]] = {
            tokens: pending.cmdTokens,
            casUniq: pending.cmdTokens[4],
            value: this.client?._unpackValue(pending as unknown as PackedData),
          };
        } catch (err) {
          retrieve.error = err as Error;
        }
      }
    }
    delete pending.data;
  }

  shutdown(): void {
    this._shutdown("Shutdown requested");
  }

  //
  // Internal methods
  //

  cmdAction_OK(cmdTokens: string[]): void {
    this.dequeueCommand()?.callback(null, cmdTokens);
  }

  cmdAction_ERROR(cmdTokens: string[]): void {
    const msg = (m: string) => (m ? ` ${m}` : "");
    const error: QueueError = new Error(`${cmdTokens[0]}${msg(cmdTokens.slice(1).join(" "))}`);
    error.cmdTokens = cmdTokens;
    this.dequeueCommand()?.callback(error);
  }

  cmdAction_RESULT(cmdTokens?: string[]): void {
    if (this.isReady() && cmdTokens) {
      const retrieve = this.peekCommand();
      const cmd = cmdTokens[0];
      const results = retrieve.results;
      if (!results[cmd]) {
        (results[cmd] as string[][]) = [];
      }
      (results[cmd] as string[][]).push(cmdTokens.slice(1));
    }
  }

  cmdAction_SINGLE_RESULT(cmdTokens: string[]): void {
    this.cmdAction_OK(cmdTokens);
  }

  cmdAction_SELF(cmdTokens: string[]): void {
    this.selfCmdHandlers[cmdTokens[0]]?.(cmdTokens);
  }

  cmdAction_undefined(cmdTokens: string[]): boolean {
    // incr/decr response
    // - <value>\r\n , where <value> is the new value of the item's data,
    //   after the increment/decrement operation was carried out.
    if (cmdTokens.length === 1 && cmdTokens[0].match(/[+-]?[0-9]+/)) {
      this.dequeueCommand()?.callback(null, cmdTokens[0]);
      return true;
    } else {
      console.log("No command action defined for", cmdTokens);
    }
    return false;
  }

  cmd_VALUE(cmdTokens: string[]): void {
    this.initiatePending(cmdTokens, +cmdTokens[3]);
  }

  cmd_VA(cmdTokens: string[]): void {
    this.initiatePending(cmdTokens, +cmdTokens[1]);
  }

  // eslint-disable-next-line
  cmd_EN(_cmdTokens: string[]): void {
    this.dequeueCommand()?.callback();
  }

  // eslint-disable-next-line
  cmd_END(_cmdTokens: string[]): void {
    this.dequeueCommand()?.callback();
  }

  _shutdown(msg: string, keepSocket?: boolean): void {
    if (this.isShutdown()) {
      return;
    }
    delete this._connectPromise;
    let cmd;
    while ((cmd = this.dequeueCommand())) {
      cmd.callback(new Error(msg));
    }
    this._status = "SHUTDOWN";
    // reset connection
    this.node?.endConnection(this);
    if (this.socket) {
      this.socket.end();
      if (!keepSocket) this.socket.destroy();
      this.socket.unref();
    }
    delete this.socket;
    delete this.client;
    delete this.node;
  }

  _checkCmdTimeout(): void {
    this._checkCmdTimer = undefined;
    const now = Date.now();

    if (this._cmdQueue.length > 0) {
      const cmd = this.peekCommand();
      let effectiveTimeout = this._cmdTimeout;

      // Account for event loop delay (ELD). If the timer fired later than
      // expected, the overshoot represents time the event loop was blocked.
      // During that time, responses sitting in the socket buffer couldn't be
      // processed, so we extend the timeout to avoid false "Command timeout"
      // errors caused by ELD rather than actual server unresponsiveness.
      if (this._lastCheckTime !== undefined) {
        const overshoot = now - this._lastCheckTime - this._cmdCheckInterval;
        if (overshoot > 0) {
          effectiveTimeout += overshoot;
        }
      }

      if (now - cmd.queuedTime > effectiveTimeout) {
        this._shutdown("Command timeout");
      } else {
        this._startCmdTimeout();
      }
    }

    this._lastCheckTime = now;
  }

  _startCmdTimeout(): void {
    if (!this._checkCmdTimer) {
      this._checkCmdTimer = setTimeout(this._checkCmdTimeout.bind(this), this._cmdCheckInterval);
    }
  }

  _setupConnection(socket: Socket): void {
    const keepAlive = this.client?.options?.keepAlive;

    if (keepAlive !== false) {
      const initialDelay =
        typeof keepAlive === "number" && Number.isFinite(keepAlive) ? keepAlive : 60000;

      socket.setKeepAlive(true, initialDelay);
    }

    if (this.client?.options?.noDelay) {
      socket.setNoDelay(true);
    }

    socket.on("data", this.onData.bind(this));

    socket.on("end", () => {
      this._shutdown("socket end");
    });

    socket.on("error", (err: Error) => {
      this._shutdown(`socket error ${err.message}`);
    });

    socket.on("close", () => {
      this._shutdown("socket close");
    });

    socket.on("timeout", () => {
      this._shutdown("socket timeout");
    });
  }
}
