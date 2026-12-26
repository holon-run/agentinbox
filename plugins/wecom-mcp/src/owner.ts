import * as net from "node:net";
import * as fs from "node:fs";
import { once } from "node:events";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type Credentials = { botId: string; secret: string };
export type Data = Record<string, unknown>;

// A separate tools process must not open another WebSocket and evict the subscriber.
function endpoint({ botId }: Credentials) {
    if (!process.getuid) throw new Error("WeCom requires Unix sockets");
    const dir = `/tmp/wecom-aibot-${process.getuid()}`;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077))
        throw new Error("Unsafe local socket directory");
    const id = createHash("sha256").update(botId).digest("hex").slice(0, 32);
    return `${dir}/${id}.sock`;
}

function sign(owner: Credentials, nonce: string, body: string) {
    return createHmac("sha256", owner.secret).update("wecom-ipc-v1:" + nonce + ":" + body).digest("hex");
}

function readLine(socket: net.Socket): Promise<string> {
    return new Promise((resolve, reject) => {
        let line = "";
        const fail = () => reject(new Error("Local tool channel closed"));
        function data(chunk: string) {
            line += chunk;
            if (line.length > 150000) return socket.destroy();
            if (!line.includes("\n")) return;
            socket.off("data", data);
            socket.off("close", fail);
            resolve(line.split("\n", 1)[0]);
        }
        socket.once("close", fail);
        socket.on("data", data);
    });
}

function prepare(socket: net.Socket) {
    socket.setEncoding("utf8");
    socket.setTimeout(20000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
}

export async function serve(owner: Credentials, dispatch: (name: string, args: Data) => Promise<Data>) {
    const path = endpoint(owner);
    // Remove only a stale socket from a crashed owner, never a live one.
    const old = fs.lstatSync(path, { throwIfNoEntry: false });
    if (old) {
        if (!old.isSocket()) throw new Error("Invalid socket path");
        const probe = net.connect(path);
        try {
            await once(probe, "connect");
            throw new Error("Subscription already running");
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "ECONNREFUSED" || fs.lstatSync(path).ino !== old.ino) throw e;
            fs.unlinkSync(path);
        } finally { probe.destroy(); }
    }
    const server = net.createServer(async socket => {
        prepare(socket);
        try {
            const nonce = randomBytes(24).toString("hex");
            socket.write(nonce + "\n");
            const line = await readLine(socket);
            const body = line.slice(64);
            if (!timingSafeEqual(Buffer.from(line.slice(0, 64)), Buffer.from(sign(owner, nonce, body))))
                return socket.destroy();
            const { name, args } = JSON.parse(body);
            if (typeof name !== "string" || !args || typeof args !== "object" || Array.isArray(args)) throw new Error();
            const result = await dispatch(name, args);
            socket.end(JSON.stringify({ result }) + "\n");
        } catch {
            socket.end('{"error":"Owner rejected tool call"}\n');
        }
    });
    server.maxConnections = 32;
    server.listen(path);
    await once(server, "listening");
    return server;
}

export async function forward(owner: Credentials, name: string, args: Data): Promise<Data> {
    const socket = net.connect(endpoint(owner));
    prepare(socket);
    try {
        const nonce = await readLine(socket);
        if (!/^[0-9a-f]{48}$/.test(nonce)) throw new Error("Invalid owner handshake");
        const body = JSON.stringify({ name, args });
        socket.write(sign(owner, nonce, body) + body + "\n");
        const reply = JSON.parse(await readLine(socket));
        if (!reply.result) throw new Error("Tool call failed");
        return reply.result;
    } finally { socket.destroy(); }
}
