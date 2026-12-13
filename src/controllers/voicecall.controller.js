// src/controllers/voicecall.controller.js
import prisma from "../config/database.js";
import { sendResponse, sendError } from "../utils/response.js";
import { sendIncomingCallPush } from "../services/push.service.js";
import { sendIncomingCallEmail } from "../services/email.service.js";

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/voice-calls/:conversationId/initiate
// ─────────────────────────────────────────────────────────────────────────────
export const initiateVoiceCall = async (req, res) => {
  try {
    const { conversationId } = req.params;
    const userId = req.user.id;
    const { callType = "voice", returnTo, returnParams } = req.body || {};

    const conversation = await prisma.conversation.findUnique({
      where: { id: conversationId },
      include: {
        users: {
          select: {
            userId: true,
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                avatar: true,
              },
            },
          },
        },
      },
    });

    if (!conversation) return sendError(res, "Conversation not found", 404);

    const isMember = conversation.users.some((u) => u.userId === userId);
    if (!isMember) return sendError(res, "Not a participant", 403);

    const other = conversation.users.find((u) => u.userId !== userId);
    if (!other)
      return sendError(res, "No other participant in conversation", 400);

    const calleeId = other.userId;

    let call = await prisma.voiceCall.findUnique({
      where: { conversationId },
    });

    if (
      call &&
      ["PENDING", "ACTIVE"].includes(call.status) &&
      call.callType === callType
    ) {
      return sendResponse(res, {
        message: "Call already in progress",
        data: { call },
      });
    }

    if (call) {
      call = await prisma.voiceCall.update({
        where: { conversationId },
        data: {
          status: "PENDING",
          callType,
          initiatorId: userId,
          receiverId: calleeId,
          startedAt: null,
          endedAt: null,
          returnTo: returnTo ?? null,
          returnParams: returnParams ?? null,
        },
      });
    } else {
      call = await prisma.voiceCall.create({
        data: {
          conversationId,
          initiatorId: userId,
          receiverId: calleeId,
          callType,
          status: "PENDING",
          returnTo: returnTo ?? null,
          returnParams: returnParams ?? null,
        },
      });
    }

    const caller = conversation.users.find((u) => u.userId === userId)?.user;
    const callerName =
      `${caller?.firstName ?? ""} ${caller?.lastName ?? ""}`.trim() ||
      "Someone";
    const callUrl = `https://call.skilledproz.com/skp-conv-${conversationId}?audio=1&video=1&notify=0&chat=0`;

    const io = req.app.get("io");
    if (io) {
      io.to(`user:${calleeId}`).emit("voice-call:incoming", {
        call: { ...call, initiator: caller ?? null, callUrl },
      });
    }

    // Push Notification
    sendIncomingCallPush(calleeId, {
      callType:
        callType === "video" ? "CONVERSATION_VIDEO" : "CONVERSATION_VOICE",
      callId: call.id,
      roomId: `skp-conv-${conversationId}`,
      callUrl,
      callerName,
      title:
        callType === "video"
          ? `Video call from ${callerName}`
          : `Voice call from ${callerName}`,
      conversationId,
    }).catch((err) => console.error("DM push failed:", err));

    // Email Notification
    try {
      const callee = await prisma.user.findUnique({
        where: { id: calleeId },
        select: { email: true, firstName: true },
      });

      if (callee?.email) {
        sendIncomingCallEmail({
          to: callee.email,
          recipientName: callee.firstName || "there",
          callerName: callerName,
          callType: callType === "video" ? "Video" : "Voice",
          conversationId: conversationId,
        }).catch((e) => console.error("Call email failed:", e.message));
      }
    } catch (err) {
      console.error("Failed to fetch callee for email:", err.message);
    }

    return sendResponse(res, {
      message: "Call initiated",
      data: { call },
    });
  } catch (err) {
    console.error("initiateVoiceCall error:", err.message);
    return sendError(res, "Failed to initiate call");
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/voice-calls/:conversationId/accept
// ─────────────────────────────────────────────────────────────────────────────
export const acceptVoiceCall = async (req, res) => {
  try {
    const { conversationId } = req.params;
    const userId = req.user.id;

    const call = await prisma.voiceCall.findUnique({
      where: { conversationId },
    });
    if (!call) return sendError(res, "Call not found", 404);
    if (call.receiverId !== userId) return sendError(res, "Forbidden", 403);
    if (call.status !== "PENDING") {
      return sendError(res, `Call is ${call.status}, cannot accept`, 400);
    }

    const updated = await prisma.voiceCall.update({
      where: { conversationId },
      data: { status: "ACTIVE", startedAt: new Date() },
    });

    await prisma.notification
      .create({
        data: {
          userId: call.initiatorId,
          title:
            updated.callType === "video"
              ? "📹 Video Call Accepted"
              : "🎙️ Voice Call Accepted",
          body: "The other party accepted your call.",
          type:
            updated.callType === "video"
              ? "VIDEO_CALL_ACCEPTED"
              : "VOICE_CALL_ACCEPTED",
          data: { conversationId, callType: updated.callType },
        },
      })
      .catch(() => {});

    return sendResponse(res, {
      message: "Call accepted",
      data: {
        call: updated,
        callType: updated.callType,
        returnTo: updated.returnTo || null,
        returnParams: updated.returnParams || null,
        bookingId: updated.bookingId || null,
      },
    });
  } catch (err) {
    console.error("acceptVoiceCall error:", err.message);
    return sendError(res, "Failed to accept call");
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/voice-calls/:conversationId/decline
// ─────────────────────────────────────────────────────────────────────────────
export const declineVoiceCall = async (req, res) => {
  try {
    const { conversationId } = req.params;
    const userId = req.user.id;

    const call = await prisma.voiceCall.findUnique({
      where: { conversationId },
    });
    if (!call) return sendError(res, "Call not found", 404);
    if (call.receiverId !== userId) return sendError(res, "Forbidden", 403);

    await prisma.voiceCall.update({
      where: { conversationId },
      data: { status: "DECLINED", endedAt: new Date() },
    });

    await prisma.notification
      .create({
        data: {
          userId: call.initiatorId,
          title:
            call.callType === "video"
              ? "📹 Video Call Declined"
              : "🎙️ Voice Call Declined",
          body: "The other party declined your call.",
          type:
            call.callType === "video"
              ? "VIDEO_CALL_DECLINED"
              : "VOICE_CALL_DECLINED",
          data: { conversationId, callType: call.callType },
        },
      })
      .catch(() => {});

    return sendResponse(res, { message: "Call declined" });
  } catch (err) {
    console.error("declineVoiceCall error:", err.message);
    return sendError(res, "Failed to decline call");
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/voice-calls/:conversationId/end
// ─────────────────────────────────────────────────────────────────────────────
export const endVoiceCall = async (req, res) => {
  try {
    const { conversationId } = req.params;
    const userId = req.user.id;

    const call = await prisma.voiceCall.findUnique({
      where: { conversationId },
    });
    if (!call) return sendError(res, "Call not found", 404);
    if (call.initiatorId !== userId && call.receiverId !== userId) {
      return sendError(res, "Forbidden", 403);
    }

    const updated = await prisma.voiceCall.update({
      where: { conversationId },
      data: { status: "ENDED", endedAt: new Date() },
    });

    return sendResponse(res, {
      message: "Call ended",
      data: {
        call: updated,
        returnTo: updated.returnTo || null,
        returnParams: updated.returnParams || null,
        bookingId: updated.bookingId || null,
      },
    });
  } catch (err) {
    console.error("endVoiceCall error:", err.message);
    return sendError(res, "Failed to end call");
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/voice-calls/:conversationId
// ─────────────────────────────────────────────────────────────────────────────
export const getVoiceCallStatus = async (req, res) => {
  try {
    const { conversationId } = req.params;

    const call = await prisma.voiceCall.findUnique({
      where: { conversationId },
    });

    if (!call) {
      return sendResponse(res, { data: { call: null, callType: null } });
    }

    return sendResponse(res, { data: { call, callType: call.callType } });
  } catch (err) {
    console.error("getVoiceCallStatus error:", err.message);
    return sendError(res, "Failed to fetch voice call");
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/voice-calls/incoming
// ─────────────────────────────────────────────────────────────────────────────
export const getIncomingVoiceCall = async (req, res) => {
  try {
    const userId = req.user.id;

    const call = await prisma.voiceCall.findFirst({
      where: { receiverId: userId, status: "PENDING" },
      orderBy: { createdAt: "desc" },
      include: {
        initiator: {
          select: { id: true, firstName: true, lastName: true, avatar: true },
        },
        conversation: { select: { id: true } },
      },
    });

    if (!call) {
      return sendResponse(res, { data: { call: null, callType: null } });
    }

    return sendResponse(res, {
      data: {
        call,
        callType: call.callType,
        conversationId: call.conversationId,
        callerName:
          `${call.initiator?.firstName || ""} ${call.initiator?.lastName || ""}`.trim(),
        returnTo: call.returnTo || null,
        returnParams: call.returnParams || null,
        bookingId: call.bookingId || null,
      },
    });
  } catch (err) {
    console.error("getIncomingVoiceCall error:", err.message);
    return sendError(res, "Failed to fetch incoming call");
  }
};
