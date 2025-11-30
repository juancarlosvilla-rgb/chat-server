import "dotenv/config";
import express from "express";
import http from "http";
import cors from "cors";
import { Server } from "socket.io";
import { randomUUID } from "crypto";

type User = { uid: string; name: string };

export type JoinAck =
  | { ok: true; count: number }
  | { ok: false; error: "BAD_REQUEST" | "ROOM_NOT_FOUND" | "ROOM_FULL" };

type ClientToServerEvents = {
  "room:join": (
    payload: { roomId: string; user: User; create?: boolean },
    ack: (res: JoinAck) => void
  ) => void;
  "chat:send": (payload: { roomId: string; text: string; user: User }) => void;
};

type ServerToClientEvents = {
  "room:users": (payload: { roomId: string; users: User[] }) => void;
  "chat:message": (payload: {
    id: string;
    roomId: string;
    uid: string;
    name: string;
    text: string;
    ts: number;
  }) => void;
};

const app = express();

const PORT = Number(process.env.PORT || 4001);
const MAX_USERS_PER_ROOM = 10;

// Permite varios origins separados por coma
const rawOrigins = process.env.CLIENT_ORIGIN || "http://localhost:5173,http://127.0.0.1:5173";
const allowedOrigins = rawOrigins.split(",").map((s) => s.trim()).filter(Boolean);

function isAllowedOrigin(origin?: string) {
  if (!origin) return true;
  if (allowedOrigins.includes("*")) return true;
  if (allowedOrigins.includes(origin)) return true;
  // fallback dev
  if (origin.startsWith("http://localhost:")) return true;
  if (origin.startsWith("http://127.0.0.1:")) return true;
  return false;
}

app.use(
  cors({
    origin: (origin, cb) => {
      if (isAllowedOrigin(origin || undefined)) cb(null, true);
      else cb(new Error("Not allowed by CORS"));
    },
    credentials: true,
  })
);
app.use(express.json());

// ===== Rooms in-memory (Sprint 2) =====
const activeRooms = new Set<string>(); // solo existen si fueron creadas
const roomUsers = new Map<string, Map<string, User>>();

function normRoomId(id: unknown) {
  return String(id || "").trim().toUpperCase();
}

function getUsers(roomId: string) {
  return Array.from(roomUsers.get(roomId)?.values() ?? []);
}

// Health
app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "chat-server", time: new Date().toISOString() });
});

// Crear room (host)
app.post("/rooms", (req, res) => {
  const roomId = normRoomId(req.body?.roomId);
  if (!roomId) return res.status(400).json({ ok: false, error: "BAD_REQUEST" });

  activeRooms.add(roomId);
  return res.json({ ok: true, roomId });
});

// Validar existencia
app.get("/rooms/:roomId/exists", (req, res) => {
  const roomId = normRoomId(req.params.roomId);
  if (!roomId) return res.status(400).json({ ok: false, error: "BAD_REQUEST" });

  return res.json({ ok: true, roomId, exists: activeRooms.has(roomId) });
});

const server = http.createServer(app);

const io = new Server<ClientToServerEvents, ServerToClientEvents>(server, {
  cors: {
    origin: (origin, cb) => {
      if (isAllowedOrigin(origin || undefined)) cb(null, true);
      else cb(new Error("Not allowed by CORS"));
    },
    credentials: true,
  },
});

io.on("connection", (socket) => {
  socket.on("room:join", ({ roomId, user, create }, ack) => {
    const rid = normRoomId(roomId);
    if (!rid || !user?.uid) return ack({ ok: false, error: "BAD_REQUEST" });

    // Si viene como host (create=true), se crea.
    if (create) activeRooms.add(rid);

    // Si NO es host y no existe, se rechaza.
    if (!activeRooms.has(rid)) {
      return ack({ ok: false, error: "ROOM_NOT_FOUND" });
    }

    const usersMap = roomUsers.get(rid) ?? new Map<string, User>();
    const isNewUser = !usersMap.has(user.uid);

    if (isNewUser && usersMap.size >= MAX_USERS_PER_ROOM) {
      return ack({ ok: false, error: "ROOM_FULL" });
    }

    usersMap.set(user.uid, { uid: user.uid, name: user.name });
    roomUsers.set(rid, usersMap);

    socket.join(rid);
    socket.data.roomId = rid;
    socket.data.uid = user.uid;

    io.to(rid).emit("room:users", { roomId: rid, users: getUsers(rid) });
    ack({ ok: true, count: usersMap.size });
  });

  socket.on("chat:send", ({ roomId, text, user }) => {
    const rid = normRoomId(roomId);
    if (!activeRooms.has(rid)) return;

    const clean = (text || "").trim();
    if (!clean) return;

    io.to(rid).emit("chat:message", {
      id: randomUUID(),
      roomId: rid,
      uid: user.uid,
      name: user.name,
      text: clean,
      ts: Date.now(),
    });
  });

  socket.on("disconnect", () => {
    const rid = socket.data.roomId as string | undefined;
    const uid = socket.data.uid as string | undefined;
    if (!rid || !uid) return;

    const usersMap = roomUsers.get(rid);
    if (!usersMap) return;

    usersMap.delete(uid);

    if (usersMap.size === 0) {
      roomUsers.delete(rid);
      activeRooms.delete(rid); // ✅ si no queda nadie, la sala “termina”
      return;
    }

    io.to(rid).emit("room:users", { roomId: rid, users: getUsers(rid) });
  });
});

server.listen(PORT, () => {
  console.log(`[chat-server] listening on :${PORT}`);
  console.log(`[chat-server] allowed origins: ${allowedOrigins.join(", ")}`);
});
