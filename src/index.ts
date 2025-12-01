import "dotenv/config";
import express from "express";
import http from "http";
import cors from "cors";
import { Server } from "socket.io";
import { randomUUID } from "crypto";

type User = { uid: string; name: string };

export type JoinAck =
  | { ok: true; count: number }
  | { ok: false; error: "BAD_REQUEST" | "ROOM_FULL" };

type ClientToServerEvents = {
  "room:join": (
    payload: { roomId: string; user: User; create?: boolean },
    ack: (res: JoinAck) => void
  ) => void;

  "room:leave": (payload: { roomId: string; uid: string }) => void;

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

// Permite varios origins separados por coma (Render + local)
const rawOrigins =
  process.env.CLIENT_ORIGIN || "http://localhost:5173,http://127.0.0.1:5173";
const allowedOrigins = rawOrigins
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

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
// ✅ Ahora la existencia real del meeting se valida por Firestore en el frontend.
// ✅ El chat-server solo maneja chat en tiempo real.
// roomId -> (uid -> User)
const roomUsers = new Map<string, Map<string, User>>();

function normRoomId(id: unknown) {
  return String(id || "").trim().toUpperCase();
}

function validRoomId(id: string) {
  return /^[A-Z0-9]{4,12}$/.test(id);
}

function getUsers(roomId: string) {
  return Array.from(roomUsers.get(roomId)?.values() ?? []);
}

function removeUserFromRoom(io: Server, rid: string, uid: string) {
  const usersMap = roomUsers.get(rid);
  if (!usersMap) return;

  usersMap.delete(uid);

  if (usersMap.size === 0) {
    roomUsers.delete(rid); // ✅ "termina" cuando queda 0 (en memoria)
    return;
  }

  io.to(rid).emit("room:users", { roomId: rid, users: getUsers(rid) });
}

// Health
app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "chat-server", time: new Date().toISOString() });
});

// (Opcional) existencia: ahora significa "hay alguien conectado en esa sala"
app.get("/rooms/:roomId/exists", (req, res) => {
  const roomId = normRoomId(req.params.roomId);
  if (!roomId || !validRoomId(roomId)) {
    return res.status(400).json({ ok: false, error: "BAD_REQUEST" });
  }

  return res.json({ ok: true, roomId, exists: roomUsers.has(roomId) });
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
  socket.on("room:join", ({ roomId, user }, ack) => {
    const rid = normRoomId(roomId);

    if (!rid || !validRoomId(rid) || !user?.uid) {
      return ack({ ok: false, error: "BAD_REQUEST" });
    }

    // ✅ Si no existe en memoria, se crea automáticamente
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

  socket.on("room:leave", ({ roomId, uid }) => {
    const rid = normRoomId(roomId);
    if (!rid || !uid) return;

    removeUserFromRoom(io as any, rid, uid);
    socket.leave(rid);

    if (socket.data.roomId === rid && socket.data.uid === uid) {
      socket.data.roomId = undefined;
      socket.data.uid = undefined;
    }
  });

  socket.on("chat:send", ({ roomId, text, user }) => {
    const rid = normRoomId(roomId);
    if (!rid || !user?.uid) return;

    // ✅ Solo envía si la sala existe en memoria (al menos alguien se unió)
    if (!roomUsers.has(rid)) return;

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

    removeUserFromRoom(io as any, rid, uid);
  });
});

server.listen(PORT, () => {
  console.log(`[chat-server] listening on :${PORT}`);
  console.log(`[chat-server] allowed origins: ${allowedOrigins.join(", ")}`);
});
