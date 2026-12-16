import Net from "net";
import { MemcacheConnection, MemcacheClient, MemcacheNode } from "../..";
import type { ConnectResultResponse } from "../..";

describe.only("MemcacheConnection", function () {
  it("waitReady should resolve connect Promise status is CONNECTING", () => {
    const x = new MemcacheConnection({ socketID: 1 } as unknown as MemcacheClient);
    const mockPromise = Promise.resolve("test");
    x._connectPromise = mockPromise;
    x._status = "CONNECTING";
    expect(x.waitReady()).toBe(mockPromise);
  });

  it("waitReady should resolve self if status is READY", (done) => {
    const x = new MemcacheConnection({ socketID: 1 } as unknown as MemcacheClient);
    x._status = "READY";
    x.waitReady().then((data) => {
      expect(data).not.toBeUndefined();
      done();
    });
  });

  it("waitReady should fail if status is INIT", () => {
    const x = new MemcacheConnection({ socketID: 1 } as unknown as MemcacheClient);
    x._status = "INIT";
    expect(() => x.waitReady()).toThrowError(Error);
  });

  it("getStatuStr should return correct strings", () => {
    const x = new MemcacheConnection({ socketID: 1 } as unknown as MemcacheClient);
    // const Status = Status;
    x._status = "INIT";
    expect(x.getStatusStr()).toBe("INIT");
    x._status = "CONNECTING";
    expect(x.getStatusStr()).toBe("CONNECTING");
    x._status = "READY";
    expect(x.getStatusStr()).toBe("READY");
    x._status = "SHUTDOWN";
    expect(x.getStatusStr()).toBe("SHUTDOWN");
  });

  it("cmdAction_ERROR should append message after command", () => {
    const x = new MemcacheConnection({ socketID: 1 } as unknown as MemcacheClient);
    let testError: Error | null | undefined;
    x.queueCommand({
      results: {},
      callback: (error: Error | null | undefined) => (testError = error),
    });
    x.cmdAction_ERROR(["test", "hello", "world"]);
    expect(testError?.message).toBe("test hello world");
  });

  it("cmdAction_undefined should return false for unknown command", () => {
    const x = new MemcacheConnection({ socketID: 1 } as unknown as MemcacheClient);
    expect(x.cmdAction_undefined(["test"])).toBeFalsy();
  });

  it("should not process result if it's been reset", () => {
    const x = new MemcacheConnection({ socketID: 1 } as unknown as MemcacheClient);
    const context = { queuedTime: 0, results: {}, callback: () => null };
    x._reset = true;
    x._cmdQueue.push(context);
    x.receiveResult({
      cmdTokens: ["test", "foo"],
      key: "bar",
    });
  });

  it("dequeueCommand should return dummy cmd if it's shutdown", () => {
    const x = new MemcacheConnection(
      {} as unknown as MemcacheClient,
      {
        socketID: 1,
        endMemcacheConnection: () => undefined,
        endConnection: () => undefined,
      } as unknown as MemcacheNode
    );
    x._shutdown("test");
    expect(x.dequeueCommand()).toBeUndefined();
  });

  it("waitDangleSocket should do nothing if socket is falsy", () => {
    const x = new MemcacheConnection(
      {} as unknown as MemcacheClient,
      {
        socketID: 1,
        endMemcacheConnection: () => undefined,
      } as unknown as MemcacheNode
    );
    (x.client as unknown) = {
      emit: () => {
        throw new Error("not expect call from waitDangleSocket");
      },
    };
    x.waitDangleSocket();
  });

  it("should not handle command action result if it's not ready", () => {
    const x = new MemcacheConnection(
      {} as unknown as MemcacheClient,
      {
        socketID: 1,
        endMemcacheConnection: () => undefined,
      } as unknown as MemcacheNode
    );
    x.peekCommand = () => {
      throw new Error("should not call peekCommand");
    };
    x.cmdAction_RESULT();
  });

  it("should only call socket.end in _shutdown if socket is valid", () => {
    const x = new MemcacheConnection(
      {} as unknown as MemcacheClient,
      {
        socketID: 1,
        endMemcacheConnection: () => undefined,
        endConnection: () => undefined,
      } as unknown as MemcacheNode
    );
    x._shutdown("test");
  });

  describe("connect-result event", () => {
    function collectResults(client: MemcacheClient): ConnectResultResponse[] {
      const results: ConnectResultResponse[] = [];
      client.on("connect-result", (result: ConnectResultResponse) => results.push(result));
      return results;
    }

    async function listen(): Promise<{ server: Net.Server; port: number }> {
      const server = Net.createServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return { server, port: (server.address() as Net.AddressInfo).port };
    }

    it("emits ok once for a connection that is established", async () => {
      const { server, port } = await listen();
      const client = new MemcacheClient({ server: { server: `127.0.0.1:${port}`, maxConnections: 1 } });
      const results = collectResults(client);
      try {
        await new MemcacheConnection(client).connect(`127.0.0.1:${port}`);
        expect(results).toEqual([{ type: "connected" }]);
      } finally {
        client.shutdown();
        server.close();
      }
    });

    it("emits a connecting error for a connection that is refused", async () => {
      const { server, port } = await listen();
      await new Promise((resolve) => server.close(resolve));
      const client = new MemcacheClient({ server: { server: `127.0.0.1:${port}`, maxConnections: 1 } });
      const results = collectResults(client);

      await expect(new MemcacheConnection(client).connect(`127.0.0.1:${port}`)).rejects.toThrow();

      expect(results).toHaveLength(1);
      const [result] = results;
      expect(result?.type).toBe("error");
      expect(result?.type === "error" && result.err.connecting).toBe(true);
    });

    it("emits a connecting error when the connect times out", async () => {
      const client = new MemcacheClient({
        server: { server: "10.255.255.1:11211", maxConnections: 1 },
        connectTimeout: 50,
      });
      const results = collectResults(client);

      await expect(new MemcacheConnection(client).connect("10.255.255.1:11211")).rejects.toThrow();

      expect(results).toHaveLength(1);
      expect(results[0]?.type).toBe("error");
    });
  });
});
