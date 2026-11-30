
import { createServer } from "http";
import mongoose from "mongoose";
import { jwtVerify } from "jose";
import { Server } from "socket.io";
import webpush from "web-push";

/* =======================================================
   CONFIGURATION
======================================================= */

const PORT = Number(process.env.PORT) || 10000;

const allowedOrigins = new Set(
  [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://localhost:8081",
    "http://127.0.0.1:8081",
    "http://localhost:19006",
    process.env.CLIENT_URL,
    ...(process.env.CLIENT_URLS || "")
      .split(",")
      .map((origin) => origin.trim()),
  ].filter(Boolean),
);

function isAllowedOrigin(origin) {
  return !origin || allowedOrigins.has(origin);
}

/* =======================================================
   WEB PUSH
======================================================= */

let webPushEnabled = false;

const vapidSubject = process.env.VAPID_SUBJECT;
const vapidPublicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;

if (vapidSubject && vapidPublicKey && vapidPrivateKey) {
  try {
    webpush.setVapidDetails(
      vapidSubject,
      vapidPublicKey,
      vapidPrivateKey,
    );

    webPushEnabled = true;
    console.log("Web Push: enabled");
  } catch (error) {
    console.error(
      "Web Push configuration error:",
      error?.message || error,
    );
  }
} else {
  console.warn(
    "Web Push disabled: VAPID environment variables are missing.",
  );
}

/* =======================================================
   MONGODB
======================================================= */

async function connectDB() {
  const uri = process.env.MONGODB_URI;

  if (!uri) {
    throw new Error("MONGODB_URI is not defined");
  }

  if (mongoose.connection.readyState === 1) {
    return;
  }

  await mongoose.connect(uri);
  console.log("MongoDB connected");
}

/* =======================================================
   SCHEMAS AND MODELS
======================================================= */

const UserSchema = new mongoose.Schema(
  {
    firstName: String,
    lastName: String,
  },
  {
    collection: "users",
    strict: false,
  },
);

const User =
  mongoose.models.User ||
  mongoose.model("User", UserSchema);

const ConversationSchema = new mongoose.Schema(
  {
    participants: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true,
      },
    ],

    conversationKey: {
      type: String,
      index: true,
    },

    lastMessage: {
      type: String,
      default: "",
    },

    lastMessageAt: {
      type: Date,
      default: Date.now,
    },

    deletedFor: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
      },
    ],
  },
  {
    timestamps: true,
    strict: false,
  },
);

const Conversation =
  mongoose.models.Conversation ||
  mongoose.model("Conversation", ConversationSchema);

const MessageSchema = new mongoose.Schema(
  {
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Conversation",
      required: true,
      index: true,
    },

    senderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    receiverId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    text: {
      type: String,
      required: true,
      trim: true,
      maxlength: 2000,
    },

    read: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
    strict: false,
  },
);

const Message =
  mongoose.models.Message ||
  mongoose.model("Message", MessageSchema);

const PushSubscriptionSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
      index: true,
    },

    endpoint: {
      type: String,
      required: true,
      unique: true,
    },

    keys: {
      p256dh: {
        type: String,
        required: true,
      },

      auth: {
        type: String,
        required: true,
      },
    },
  },
  {
    timestamps: true,
    strict: false,
  },
);

const PushSubscription =
  mongoose.models.PushSubscription ||
  mongoose.model("PushSubscription", PushSubscriptionSchema);

/* =======================================================
   HELPERS
======================================================= */

function parseCookies(cookieHeader = "") {
  const cookies = {};

  for (const part of cookieHeader.split(";")) {
    const index = part.indexOf("=");

    if (index === -1) continue;

    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();

    try {
      cookies[key] = decodeURIComponent(value);
    } catch {
      cookies[key] = value;
    }
  }

  return cookies;
}

async function verifyAuthToken(token) {
  if (!token) return null;

  const secret = process.env.AUTH_SECRET;

  if (!secret) {
    console.error("AUTH_SECRET is missing");
    return null;
  }

  try {
    const secretKey = new TextEncoder().encode(secret);

    const { payload } = await jwtVerify(token, secretKey, {
      algorithms: ["HS256"],
    });

    if (
      typeof payload.userId !== "string" ||
      !mongoose.isValidObjectId(payload.userId)
    ) {
      return null;
    }

    if (
      payload.tokenType !== undefined &&
      payload.tokenType !== "socket"
    ) {
      return null;
    }

    return {
      userId: payload.userId,
    };
  } catch (error) {
    console.error(
      "Socket JWT verification failed:",
      error?.message || error,
    );

    return null;
  }
}

function validObjectId(id) {
  return (
    typeof id === "string" &&
    mongoose.isValidObjectId(id)
  );
}

function safeAck(callback, result) {
  if (typeof callback === "function") {
    callback(result);
  }
}

async function getSenderName(userId) {
  try {
    const user = await User.findById(userId)
      .select("firstName lastName")
      .lean();

    if (!user) return "Someone";

    const firstName =
      typeof user.firstName === "string"
        ? user.firstName.trim()
        : "";

    const lastName =
      typeof user.lastName === "string"
        ? user.lastName.trim()
        : "";

    return `${firstName} ${lastName}`.trim() || "Someone";
  } catch (error) {
    console.error(
      "GET_SENDER_NAME_ERROR:",
      error?.message || error,
    );

    return "Someone";
  }
}

/* =======================================================
   WEB PUSH HELPER
======================================================= */

async function sendPushNotificationToUser(userId, payload) {
  if (!webPushEnabled) return;

  try {
    const subscriptions = await PushSubscription.find({
      userId: String(userId),
    }).lean();

    await Promise.allSettled(
      subscriptions.map(async (subscription) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: subscription.endpoint,
              keys: {
                p256dh: subscription.keys.p256dh,
                auth: subscription.keys.auth,
              },
            },
            JSON.stringify(payload),
            {
              TTL: 3600,
              urgency: "high",
            },
          );
        } catch (error) {
          if (
            error?.statusCode === 404 ||
            error?.statusCode === 410
          ) {
            await PushSubscription.deleteOne({
              _id: subscription._id,
            });
          } else {
            console.error(
              "Push send failed:",
              error?.message || error,
            );
          }
        }
      }),
    );
  } catch (error) {
    console.error(
      "WEB_PUSH_SEND_ERROR:",
      error?.message || error,
    );
  }
}

/* =======================================================
   HTTP SERVER AND HEALTH CHECK
======================================================= */

const httpServer = createServer((req, res) => {
  const pathname = new URL(
    req.url || "/",
    "http://localhost",
  ).pathname;

  if (req.method === "GET" && pathname === "/health") {
    const healthy = mongoose.connection.readyState === 1;

    res.writeHead(healthy ? 200 : 503, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });

    res.end(
      JSON.stringify({
        success: healthy,
        service: "matrimoni-socket",
        database: healthy ? "connected" : "disconnected",
      }),
    );

    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8",
  });

  res.end("Matrimonial Socket.IO server is running");
});

/* =======================================================
   SOCKET.IO SERVER
======================================================= */

const io = new Server(httpServer, {
  path: "/socket.io",

  cors: {
    origin(origin, callback) {
      if (isAllowedOrigin(origin)) {
        callback(null, true);
      } else {
        console.warn("Socket CORS rejected origin:", origin);
        callback(new Error("Origin not allowed by Socket.IO CORS"));
      }
    },

    credentials: true,
  },

  transports: ["websocket", "polling"],
  pingTimeout: 20000,
  pingInterval: 25000,
});

/* =======================================================
   SOCKET AUTHENTICATION
======================================================= */

io.use(async (socket, next) => {
  try {
    const socketToken = socket.handshake.auth?.token;

    const cookies = parseCookies(
      socket.handshake.headers.cookie || "",
    );

    const cookieToken = cookies.matrimonial_session;
    const token = socketToken || cookieToken;

    if (!token) {
      return next(new Error("Unauthorized"));
    }

    const session = await verifyAuthToken(token);

    if (!session?.userId) {
      return next(new Error("Unauthorized"));
    }

    socket.userId = String(session.userId);

    next();
  } catch (error) {
    console.error(
      "Socket authentication error:",
      error?.message || error,
    );

    next(new Error("Socket authentication failed"));
  }
});

/* =======================================================
   ONLINE USERS
======================================================= */

const onlineUsers = new Map();

/* =======================================================
   SOCKET EVENTS
======================================================= */

io.on("connection", (socket) => {
  const userId = String(socket.userId);

  console.log(
    "Socket connected:",
    socket.id,
    "user:",
    userId,
  );

  if (!onlineUsers.has(userId)) {
    onlineUsers.set(userId, new Set());
  }

  onlineUsers.get(userId).add(socket.id);
  socket.join(`user:${userId}`);

  io.emit("presence:update", {
    userId,
    online: true,
  });

  /* =====================================================
     JOIN CONVERSATION
  ===================================================== */

  socket.on("conversation:join", async (payload) => {
    try {
      const conversationId = payload?.conversationId;

      if (!validObjectId(conversationId)) return;

      const conversation = await Conversation.findOne({
        _id: conversationId,
        participants: userId,
      }).lean();

      if (!conversation) {
        console.warn(
          "Unauthorized conversation join:",
          userId,
          conversationId,
        );

        return;
      }

      socket.join(`conversation:${conversationId}`);
    } catch (error) {
      console.error(
        "conversation:join error:",
        error?.message || error,
      );
    }
  });

  /* =====================================================
     LEAVE CONVERSATION
  ===================================================== */

  socket.on("conversation:leave", async (payload) => {
    try {
      const conversationId = payload?.conversationId;

      if (!validObjectId(conversationId)) return;

      const conversation = await Conversation.exists({
        _id: conversationId,
        participants: userId,
      });

      if (conversation) {
        socket.leave(`conversation:${conversationId}`);
      }
    } catch (error) {
      console.error(
        "conversation:leave error:",
        error?.message || error,
      );
    }
  });

  /* =====================================================
     SEND MESSAGE
  ===================================================== */

  socket.on("message:send", async (payload, callback) => {
    try {
      const conversationId = payload?.conversationId;

      const text =
        typeof payload?.text === "string"
          ? payload.text.trim()
          : "";

      if (!validObjectId(conversationId)) {
        safeAck(callback, {
          success: false,
          message: "Invalid conversation ID",
        });

        return;
      }

      if (!text || text.length > 2000) {
        safeAck(callback, {
          success: false,
          message: text
            ? "Message cannot exceed 2000 characters"
            : "Message text is required",
        });

        return;
      }

      const conversation = await Conversation.findOne({
        _id: conversationId,
        participants: userId,
      });

      if (!conversation) {
        safeAck(callback, {
          success: false,
          message: "Conversation not found",
        });

        return;
      }

      const receiverId = conversation.participants.find(
        (participantId) => String(participantId) !== userId,
      );

      if (!receiverId) {
        safeAck(callback, {
          success: false,
          message: "Receiver not found",
        });

        return;
      }

      const receiverUserId = String(receiverId);
      const senderName = await getSenderName(userId);

      const message = await Message.create({
        conversationId: conversation._id,
        senderId: new mongoose.Types.ObjectId(userId),
        receiverId,
        text,
        read: false,
      });

      await Conversation.findByIdAndUpdate(
        conversation._id,
        {
          $set: {
            lastMessage: text,
            lastMessageAt: message.createdAt,
          },
        },
      );

      const messagePayload = {
        conversationId: String(conversation._id),

        message: {
          id: String(message._id),
          _id: String(message._id),
          conversationId: String(message.conversationId),
          senderId: String(message.senderId),
          receiverId: String(message.receiverId),
          text: message.text,
          read: message.read,
          createdAt: message.createdAt?.toISOString(),
          updatedAt: message.updatedAt?.toISOString(),
        },
      };

      io.to(`user:${userId}`).emit(
        "message:new",
        messagePayload,
      );

      io.to(`user:${receiverUserId}`).emit(
        "message:new",
        messagePayload,
      );

      const receiverSockets = onlineUsers.get(receiverUserId);
      const receiverIsOnline = Boolean(receiverSockets?.size);

      if (!receiverIsOnline) {
        await sendPushNotificationToUser(receiverUserId, {
          title: `${senderName} sent you a message`,

          body:
            text.length > 100
              ? `${text.slice(0, 100)}...`
              : text,

          senderName,
          icon: "/icons/icon-192.png",
          badge: "/icons/icon-192.png",
          url: `/messages?profile=${encodeURIComponent(userId)}`,
          conversationId: String(conversation._id),
          senderId: userId,
          tag: `message-${String(message._id)}`,
        });
      }

      safeAck(callback, {
        success: true,
        message: "Message sent",
        messageId: String(message._id),
      });

      console.log("Message sent:", {
        conversationId: String(conversation._id),
        senderId: userId,
        receiverId: receiverUserId,
        pushEnabled: webPushEnabled,
        receiverOnline: receiverIsOnline,
      });
    } catch (error) {
      console.error(
        "message:send error:",
        error?.message || error,
      );

      safeAck(callback, {
        success: false,
        message: "Unable to send message",
      });
    }
  });

  /* =====================================================
     MESSAGE READ RECEIPTS
  ===================================================== */

  socket.on("message:read", async (payload, callback) => {
    try {
      const conversationId = payload?.conversationId;

      if (!validObjectId(conversationId)) {
        safeAck(callback, {
          success: false,
          message: "Invalid conversation ID",
        });

        return;
      }

      const conversation = await Conversation.findOne({
        _id: conversationId,
        participants: userId,
      }).lean();

      if (!conversation) {
        safeAck(callback, {
          success: false,
          message: "Conversation not found",
        });

        return;
      }

      const unreadMessages = await Message.find({
        conversationId,
        receiverId: userId,
        read: false,
      })
        .select("_id senderId")
        .lean();

      if (!unreadMessages.length) {
        safeAck(callback, {
          success: true,
          messageIds: [],
        });

        return;
      }

      const unreadIds = unreadMessages.map(
        (message) => message._id,
      );

      await Message.updateMany(
        {
          _id: { $in: unreadIds },
          receiverId: userId,
          read: false,
        },
        {
          $set: { read: true },
        },
      );

      for (const message of unreadMessages) {
        io.to(`user:${String(message.senderId)}`).emit(
          "message:read",
          {
            conversationId: String(conversationId),
            messageId: String(message._id),
            read: true,
          },
        );
      }

      safeAck(callback, {
        success: true,
        messageIds: unreadIds.map(String),
      });
    } catch (error) {
      console.error(
        "message:read error:",
        error?.message || error,
      );

      safeAck(callback, {
        success: false,
        message: "Unable to mark messages as read",
      });
    }
  });

  /* =====================================================
     DISCONNECT AND PRESENCE
  ===================================================== */

  socket.on("disconnect", (reason) => {
    console.log(
      "Socket disconnected:",
      socket.id,
      "user:",
      userId,
      "reason:",
      reason,
    );

    const userSockets = onlineUsers.get(userId);

    if (userSockets) {
      userSockets.delete(socket.id);

      if (userSockets.size === 0) {
        onlineUsers.delete(userId);

        io.emit("presence:update", {
          userId,
          online: false,
        });
      }
    }
  });
});

/* =======================================================
   START SERVER
======================================================= */

async function startServer() {
  try {
    await connectDB();

    httpServer.listen(PORT, "0.0.0.0", () => {
      console.log("========================================");
      console.log(`Socket.IO server listening on port ${PORT}`);
      console.log("Socket.IO path: /socket.io");
      console.log("Health check: /health");
      console.log(`Web Push: ${webPushEnabled ? "Enabled" : "Disabled"}`);
      console.log("Allowed origins:", [...allowedOrigins]);
      console.log("========================================");
    });
  } catch (error) {
    console.error(
      "Server startup failed:",
      error?.message || error,
    );

    process.exit(1);
  }
}

startServer();
