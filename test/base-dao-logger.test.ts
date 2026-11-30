import { BaseDAO, BaseModel, configureDao, DaoLogger, mapper } from "../src";

type DaoLogInput = { message: string; [key: string]: unknown };

class Widget extends BaseModel {
    id?: string;
}

class WidgetDAO extends BaseDAO<Widget> {}

const dao = new WidgetDAO();

type Line = { method: string; input: DaoLogInput };

function fakeLogger(): { logger: DaoLogger; lines: Line[] } {
    const lines: Line[] = [];
    const write = (method: string) => (input: DaoLogInput) => {
        lines.push({ method, input });
    };
    return {
        logger: {
            trace: write("trace"),
            debug: write("debug"),
            info: write("info"),
            warn: write("warn"),
            error: write("error"),
        },
        lines,
    };
}

function spyConsole(): Line[] {
    const lines: Line[] = [];
    for (const method of ["trace", "debug", "info", "log", "warn", "error"] as const) {
        jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
            lines.push({ method, input: args[0] as DaoLogInput });
        });
    }
    return lines;
}

function mockQuery(count: number) {
    jest.spyOn(mapper, "query").mockImplementation((() => {
        const items = (async function* () {
            for (let i = 0; i < count; i++) yield Object.assign(new Widget(), { id: String(i) });
        })();
        return Object.assign(items, { pages: () => ({ lastEvaluatedKey: undefined }) });
    }) as any);
}

const token = Buffer.from(JSON.stringify({ id: "abc" })).toString("base64");

describe("BaseDAO logging", () => {
    afterEach(() => {
        jest.restoreAllMocks();
        configureDao({ logger: undefined });
    });

    it("writes to console by default: one object per line, message and daoName first", async () => {
        const lines = spyConsole();
        mockQuery(100);

        dao.decode(token);
        await dao.customQuery(Widget, { id: "1" });

        expect(lines.map((l) => [l.method, l.input.message])).toEqual([
            ["info", "Incoming Last Evaluated Key"],
            ["debug", "Read items for current query"],
            ["debug", "Total time for complete query"],
        ]);
        expect(lines[0].input).toEqual({
            message: "Incoming Last Evaluated Key",
            daoName: "widget",
            lastEvaluatedKey: { id: "abc" },
        });
        expect(Object.keys(lines[0].input)).toEqual(["message", "daoName", "lastEvaluatedKey"]);
    });

    it("sends every line to the logger passed to configureDao, at its own level, and nothing to console", async () => {
        const consoleLines = spyConsole();
        const { logger, lines } = fakeLogger();
        configureDao({ logger });
        mockQuery(100);

        dao.decode(token);
        await dao.customQuery(Widget, { id: "1" });
        (dao as any).logger.warn({ message: "w" });
        (dao as any).logger.error({ message: "e" });

        expect(lines.map((l) => l.method)).toEqual(["info", "debug", "debug", "warn", "error"]);
        expect(lines[1].input).toEqual({ message: "Read items for current query", daoName: "widget", itemCount: 100 });
        expect(consoleLines).toEqual([]);
    });

    it("keeps the logger when configureDao is called again without one", () => {
        const { logger, lines } = fakeLogger();
        configureDao({ logger });
        configureDao({ strictCacheKeyCheck: false });

        dao.decode(token);

        expect(lines).toHaveLength(1);
    });

    it("goes back to console when the logger is set to undefined", () => {
        const consoleLines = spyConsole();
        const { logger, lines } = fakeLogger();
        configureDao({ logger });
        configureDao({ logger: undefined });

        dao.decode(token);

        expect(lines).toEqual([]);
        expect(consoleLines.map((l) => l.method)).toEqual(["info"]);
    });

    it("calls the logger's methods on the logger itself", () => {
        class ClassLogger implements DaoLogger {
            lines: DaoLogInput[] = [];
            trace(input: DaoLogInput) {
                this.lines.push(input);
            }
            debug(input: DaoLogInput) {
                this.lines.push(input);
            }
            info(input: DaoLogInput) {
                this.lines.push(input);
            }
            warn(input: DaoLogInput) {
                this.lines.push(input);
            }
            error(input: DaoLogInput) {
                this.lines.push(input);
            }
        }
        const logger = new ClassLogger();
        configureDao({ logger });

        dao.decode(token);

        expect(logger.lines.map((l) => l.message)).toEqual(["Incoming Last Evaluated Key"]);
    });

    it("logs a non-retryable parallelBatchPut error with the Error itself, then rethrows it", async () => {
        const { logger, lines } = fakeLogger();
        configureDao({ logger });
        const failure = Object.assign(new Error("bad item"), { name: "ValidationException" });
        jest.spyOn(mapper, "batchPut").mockImplementation(async function* () {
            yield* [];
            throw failure;
        } as any);

        await expect(dao.parallelBatchPut([Object.assign(new Widget(), { id: "1" })], 1, 1, false)).rejects.toBe(
            failure
        );

        expect(lines[0]).toEqual({
            method: "info",
            input: {
                message: "ParallelBatchPutFailure: non-retryable error",
                daoName: "widget",
                itemCount: 1,
                error: failure,
            },
        });
        expect(lines[0].input.error).toBe(failure);
    });

    it("keeps the BatchUpdateFailure prefix on both batchUpdate failure lines", async () => {
        const { logger, lines } = fakeLogger();
        configureDao({ logger });
        const failure = new Error("conditional check failed");
        jest.spyOn(dao, "update").mockRejectedValue(failure);

        await dao.batchUpdate([Object.assign(new Widget(), { id: "1" })], 1);

        const messages = lines.map((l) => l.input.message);
        expect(lines[0].input).toEqual({
            message: "BatchUpdateFailure: Failed to update item",
            daoName: "widget",
            index: 0,
            error: failure,
        });
        expect(messages).toContain("Batch update progress");
        expect(messages.at(-1)).toBe("BatchUpdateFailure: Failed to do batch update");
        expect(lines.at(-1)?.input).toMatchObject({ failedCount: 1, totalCount: 1 });
    });

    it("each logger method goes to the same console method by default", () => {
        const lines = spyConsole();
        const logger = (dao as any).logger as DaoLogger;

        logger.trace({ message: "t" });
        logger.debug({ message: "d" });
        logger.info({ message: "i" });
        logger.warn({ message: "w" });
        logger.error({ message: "e" });

        expect(lines.map((l) => l.method)).toEqual(["trace", "debug", "info", "warn", "error"]);
    });

    it("writes the update payload line at debug, not info", async () => {
        const { logger, lines } = fakeLogger();
        configureDao({ logger });
        jest.spyOn(mapper, "executeUpdateExpression").mockResolvedValue(new Widget() as any);

        await dao.updateUsingUpdateExpression(Widget, { id: "1" }, { id: "1" });

        expect(lines).toEqual([
            {
                method: "debug",
                input: { message: "Update expression attributes", daoName: "widget", attributes: { id: "1" } },
            },
        ]);
    });

    it("logs a retryable parallelBatchPut failure and the total time at info", async () => {
        const { logger, lines } = fakeLogger();
        configureDao({ logger });
        jest.spyOn(global, "setTimeout").mockImplementation(((fn: () => void) => {
            fn();
            return 0;
        }) as any);
        const throttled = Object.assign(new Error("slow down"), { name: "ProvisionedThroughputExceededException" });
        jest.spyOn(dao, "batchPut")
            .mockRejectedValueOnce(throttled)
            .mockResolvedValueOnce([Object.assign(new Widget(), { id: "1" })]);

        await dao.parallelBatchPut([Object.assign(new Widget(), { id: "1" })], 1, 1, false);

        expect(lines.map((l) => [l.method, l.input])).toEqual([
            ["info", { message: "There are failed items", daoName: "widget", initialSegmentCount: 1, segmentCount: 1 }],
            [
                "info",
                { message: "Total time for complete parallel put", daoName: "widget", durationMs: expect.any(Number) },
            ],
        ]);
    });

    it("paginationQuery logs the incoming key and its total time; a bad token logs nothing", async () => {
        const { logger, lines } = fakeLogger();
        configureDao({ logger });
        mockQuery(1);

        await dao.paginationQuery(Widget, { id: "1" }, undefined, token);
        expect(() => dao.decode("not-a-token")).toThrow("Invalid continuationToken");

        expect(lines.map((l) => [l.method, l.input.message])).toEqual([
            ["info", "Incoming Last Evaluated Key"],
            ["info", "Total time for pagination query"],
        ]);
    });
});
