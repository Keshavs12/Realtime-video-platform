import { useCallback, useEffect, useRef, useState } from "react";
import { io, Socket } from "socket.io-client";

// STUN alone is usually enough on a shared LAN. Once peers are on separate
// networks (e.g. testing over the internet via ngrok), a symmetric NAT or
// restrictive firewall can block direct P2P entirely, so a TURN relay is
// needed as a fallback. The Open Relay Project's shared public TURN
// credentials used here previously are community-shared and go dead
// unpredictably (confirmed via chrome://webrtc-internals: "ICE failed, your
// TURN server appears to be broken"), so TURN credentials are now fetched
// from a dedicated Metered.ca account per-user at connect time instead of
// hardcoded — see fetchIceServers below. Sign up free at
// https://dashboard.metered.ca, create an app, and set METERED_DOMAIN /
// METERED_API_KEY on the SERVER (apps/server/.env). The browser asks the API.
const FALLBACK_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun2.l.google.com:19302" },
];

// Fetches short-lived TURN credentials from Metered.ca or custom direct TURN server.
// Falls back to Google STUN servers if external TURN is unreachable.
const fetchIceServers = async (): Promise<RTCIceServer[]> => {
  const directTurnUrl = process.env.NEXT_PUBLIC_TURN_URL;
  const directTurnUser = process.env.NEXT_PUBLIC_TURN_USERNAME;
  const directTurnCred = process.env.NEXT_PUBLIC_TURN_CREDENTIAL;

  const directServers: RTCIceServer[] = [];
  if (directTurnUrl) {
    directServers.push({
      urls: directTurnUrl.includes(",") ? directTurnUrl.split(",") : directTurnUrl,
      username: directTurnUser || undefined,
      credential: directTurnCred || undefined,
    });
  }

  // TURN credentials come from our own server, which holds the Metered API key.
  // (The key used to be a NEXT_PUBLIC_* variable, i.e. shipped to every browser.)
  try {
    const apiBase = process.env.NEXT_PUBLIC_API_URL || "http://localhost:5000/api/v1";
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(`${apiBase}/rooms/ice-servers`, {
      signal: controller.signal,
      headers: { "ngrok-skip-browser-warning": "true" },
    });
    clearTimeout(timeoutId);
    if (res.ok) {
      const body = await res.json();
      const servers: RTCIceServer[] = body?.data?.iceServers;
      if (Array.isArray(servers) && servers.length > 0) {
        return [...servers, ...directServers];
      }
    }
  } catch (err) {
    console.warn("[WebRTC] Could not fetch ICE servers from API, continuing with STUN only:", err);
  }

  return [...FALLBACK_ICE_SERVERS, ...directServers];
};

export interface Peer {
  socketId: string;
  userId: string;
  name?: string;
  stream: MediaStream;
  isHost?: boolean;
}

export interface PresenceUser {
  socketId: string;
  userId: string;
  name?: string;
  isHost?: boolean;
}

export interface PeerMediaState {
  isVideoMuted?: boolean;
  isAudioMuted?: boolean;
}

export interface HandRaisedUser {
  socketId: string;
  userId: string;
  name: string;
}

export interface FloatingReaction {
  id: string;
  emoji: string;
  fromName: string;
  fromSocketId: string;
}

export interface PollOption {
  id: string;
  text: string;
  votes: number;
}

export interface PollItem {
  id: string;
  question: string;
  creatorName: string;
  options: PollOption[];
  voters?: Record<string, string>;
  createdAt?: number;
}

export interface WaitingGuest {
  socketId: string;
  userId: string;
  name: string;
  requestedAt: number;
}

export interface MediaDeviceOption {
  deviceId: string;
  label: string;
}

export interface ChatMessage {
  userId?: string;
  name?: string;
  message: string;
  at: number;
  isLocal: boolean;
}

export interface NetworkQualityStats {
  quality: "good" | "fair" | "poor";
  rttMs: number;
  packetLossPercent: number;
  connectionState: string;
  isReconnecting: boolean;
}

// Gentle synthetic chime played using Web Audio API when a remote chat message arrives
const playChatChime = () => {
  try {
    const AudioCtx =
      typeof window !== "undefined"
        ? window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
        : null;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = "sine";
    osc.frequency.setValueAtTime(587.33, ctx.currentTime); // D5
    osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.08); // A5

    gain.gain.setValueAtTime(0.06, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.25);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.25);

    setTimeout(() => {
      ctx.close().catch(() => {});
    }, 400);
  } catch {
    // Audio autoplay restrictions on un-interacted windows
  }
};

const removePeerFromList = (list: PresenceUser[], socketId: string, userId?: string) =>
  list.filter((p) => p.socketId !== socketId && (!userId || p.userId !== userId));

const addPeerToList = (list: PresenceUser[], item: PresenceUser) => [
  ...list.filter((p) => p.userId !== item.userId && p.socketId !== item.socketId),
  item,
];

const updatePeerDetails = (
  list: Peer[],
  socketId: string,
  ansUserId?: string,
  ansName?: string,
  isHost?: boolean
) =>
  list.map((p) =>
    p.socketId === socketId || (ansUserId && p.userId === ansUserId)
      ? {
          ...p,
          userId: ansUserId || p.userId,
          name: ansName || p.name,
          isHost: isHost ?? p.isHost,
        }
      : p
  );

const toggleRaisedHandUser = (
  prev: HandRaisedUser[],
  socketId: string,
  userId: string,
  name: string,
  isRaised: boolean
): HandRaisedUser[] => {
  if (!isRaised) {
    return prev.filter((h) => h.socketId !== socketId);
  }
  if (prev.some((h) => h.socketId === socketId)) {
    return prev;
  }
  return [...prev, { socketId, userId, name }];
};

const removeHandRaisedBySocket = (prev: HandRaisedUser[], socketId: string): HandRaisedUser[] =>
  prev.filter((h) => h.socketId !== socketId);

const removeReactionById = (prev: FloatingReaction[], id: string): FloatingReaction[] =>
  prev.filter((r) => r.id !== id);

const updatePeerDisplayName = <T extends { socketId: string; name?: string }>(
  items: T[],
  socketId: string,
  newName: string
): T[] => items.map((item) => (item.socketId === socketId ? { ...item, name: newName } : item));

const updatePresenceOnSignaling = (
  list: PresenceUser[],
  fromSocketId: string,
  peerUserId?: string,
  peerName?: string
): PresenceUser[] =>
  list.map((p) => {
    if (p.socketId === fromSocketId || (peerUserId && p.userId === peerUserId)) {
      return {
        ...p,
        name: peerName || p.name,
        userId: peerUserId || p.userId,
      };
    }
    return p;
  });

const updateScreenSharingPeers = (
  prev: Set<string>,
  socketId: string,
  isSharing: boolean
): Set<string> => {
  const next = new Set(prev);
  if (isSharing) {
    next.add(socketId);
  } else {
    next.delete(socketId);
  }
  return next;
};


/**
 * Custom React hook for WebRTC multi-peer video rooms and signaling.
 * Handles local media stream, Socket.IO connections, WebRTC peer connections, and presence list.
 */
export const useRoom = (
  roomId: string,
  user: { id: string; name: string; email?: string } | null,
  guestName?: string,
  isJoined: boolean = true
) => {
  const [guestId] = useState(() => {
    const getSecureRandomId = () => {
      const suffix = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID().slice(0, 8)
        : Date.now().toString(36);
      return `guest-${suffix}`;
    };
    if (typeof window !== "undefined") {
      const stored = sessionStorage.getItem("supercall_guest_id");
      if (stored) return stored;
      const created = getSecureRandomId();
      sessionStorage.setItem("supercall_guest_id", created);
      return created;
    }
    return getSecureRandomId();
  });

  const effectiveUserId = user?.id || guestId;
  const effectiveName = user?.name || guestName?.trim() || "Guest";
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [peers, setPeers] = useState<Peer[]>([]);
  const [presenceList, setPresenceList] = useState<PresenceUser[]>([]);
  const [isAudioMuted, setIsAudioMuted] = useState(false);
  const [isVideoMuted, setIsVideoMuted] = useState(false);
  useEffect(() => {
    isVideoMutedRef.current = isVideoMuted;
  }, [isVideoMuted]);
  const [peerMediaStatus, setPeerMediaStatus] = useState<{ [socketId: string]: PeerMediaState }>({});
  const [videoDevices, setVideoDevices] = useState<MediaDeviceOption[]>([]);
  const [audioDevices, setAudioDevices] = useState<MediaDeviceOption[]>([]);
  const [selectedVideoDeviceId, setSelectedVideoDeviceId] = useState<string>("");
  const [selectedAudioDeviceId, setSelectedAudioDeviceId] = useState<string>("");
  const [roomNotFound, setRoomNotFound] = useState(false);
  const [roomFull, setRoomFull] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isScreenSharing, setIsScreenSharing] = useState(false);
  const [speakingMap, setSpeakingMap] = useState<{ [id: string]: boolean }>({});
  const [networkQuality, setNetworkQuality] = useState<{ [socketId: string]: NetworkQualityStats }>({});
  const [isLowBandwidthMode, setIsLowBandwidthMode] = useState(false);
  const isLowBandwidthModeRef = useRef(false);

  // Pillar 2 (Option 2) Collaboration states: Host controls, Hand raise, Reactions, Screen share
  const [isHost, setIsHost] = useState(false);
  const [isRoomLocked, setIsRoomLocked] = useState(false);
  const [roomLockedError, setRoomLockedError] = useState(false);
  const [kickedFromRoom, setKickedFromRoom] = useState(false);
  const [hostNotification, setHostNotification] = useState<string | null>(null);
  const [raisedHands, setRaisedHands] = useState<HandRaisedUser[]>([]);
  const [isLocalHandRaised, setIsLocalHandRaised] = useState(false);
  const [screenSharingPeers, setScreenSharingPeers] = useState<Set<string>>(new Set());
  const [reactions, setReactions] = useState<FloatingReaction[]>([]);
  const scheduleReactionRemoval = useCallback((id: string) => {
    setTimeout(() => {
      setReactions((prev) => removeReactionById(prev, id));
    }, 3500);
  }, []);

  // Real-Time Multiplayer Polls & Shared Notes
  const [polls, setPolls] = useState<PollItem[]>([]);
  const [sharedNotes, setSharedNotes] = useState<string>("");
  const [notesUpdatedBy, setNotesUpdatedBy] = useState<string | null>(null);

  // Host Waiting Room (Lobby Knock-to-Join)
  const [isWaitingForAdmission, setIsWaitingForAdmission] = useState(false);
  const [isWaitingRoomEnabled, setIsWaitingRoomEnabled] = useState(false);
  const [waitingGuestsQueue, setWaitingGuestsQueue] = useState<WaitingGuest[]>([]);
  const [waitingRoomPendingMessage, setWaitingRoomPendingMessage] = useState<string | null>(null);

  const [socketInstance, setSocketInstance] = useState<Socket | null>(null);

  const socketRef = useRef<Socket | null>(null);
  const peerConnectionsRef = useRef<{ [socketId: string]: RTCPeerConnection }>({});
  const localStreamRef = useRef<MediaStream | null>(null);
  const iceCandidatesQueueRef = useRef<{ [socketId: string]: RTCIceCandidateInit[] }>({});
  const iceServersRef = useRef<RTCIceServer[]>(FALLBACK_ICE_SERVERS);
  // The original camera video track, stashed while screen sharing is active
  // so it can be restored without re-requesting getUserMedia.
  const cameraTrackRef = useRef<MediaStreamTrack | null>(null);
  const wasVideoMutedBeforeScreenShareRef = useRef(false);
  // Tracks which side originally sent the offer for each peer connection, so that
  // only the offerer attempts an ICE restart on failure (avoids both sides
  // racing to renegotiate at once).
  const peerRolesRef = useRef<{ [socketId: string]: "offerer" | "answerer" }>({});
  // Backoff state for ICE restarts — without this, a persistently broken
  // TURN path retries instantly forever, hammering the signaling server and
  // burning TURN quota instead of surfacing that the connection is unrecoverable.
  const iceRestartAttemptsRef = useRef<{ [socketId: string]: number }>({});
  const iceRestartTimeoutRef = useRef<{ [socketId: string]: ReturnType<typeof setTimeout> }>({});
  const peerDetailsRef = useRef<{ [socketId: string]: { userId?: string; name?: string; isHost?: boolean } }>({});
  const isAudioMutedRef = useRef(false);
  // One timer for the host notification banner, so an older auto-hide can't clear a newer message.
  const hostNotificationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Mixes shared-screen audio with the mic while presenting (see startScreenShare).
  const screenAudioMixRef = useRef<{
    context: AudioContext;
    destination: MediaStreamAudioDestinationNode;
    micSource: MediaStreamAudioSourceNode | null;
    screenAudioTracks: MediaStreamTrack[];
  } | null>(null);

  const showHostNotification = (message: string, autoHideMs?: number) => {
    if (hostNotificationTimerRef.current) clearTimeout(hostNotificationTimerRef.current);
    hostNotificationTimerRef.current = null;
    setHostNotification(message);
    if (autoHideMs) {
      hostNotificationTimerRef.current = setTimeout(() => setHostNotification(null), autoHideMs);
    }
  };

  // Stops mixing screen audio into the outgoing audio. With restoreMic, peers get the plain mic again.
  const teardownScreenAudioMix = (restoreMic: boolean) => {
    const mix = screenAudioMixRef.current;
    if (!mix) return;
    screenAudioMixRef.current = null;
    mix.screenAudioTracks.forEach((t) => t.stop());
    if (restoreMic) {
      const micTrack = localStreamRef.current?.getAudioTracks()[0];
      if (micTrack) {
        Object.values(peerConnectionsRef.current).forEach((pc) => {
          const sender = pc.getSenders().find((s) => s.track?.kind === "audio");
          void sender?.replaceTrack(micTrack);
        });
      }
    }
    void mix.context.close().catch(() => {});
  };
  // Mirrors isVideoMuted for socket handlers registered once inside the main effect.
  const isVideoMutedRef = useRef(false);
  // Read by the screen track's onended handler, which captures a stale render.
  const isScreenSharingRef = useRef(false);
  const wasVideoMutedBeforeLowBandwidthRef = useRef(false);
  const audioAnalysersRef = useRef<{
    [key: string]: {
      context: AudioContext;
      analyser: AnalyserNode;
      source: MediaStreamAudioSourceNode;
    };
  }>({});

  // Helper to attach Web Audio Analyser to monitor microphone volume for Active Speaker Detection
  const attachAudioAnalyser = (key: string, stream: MediaStream) => {
    try {
      const audioTracks = stream.getAudioTracks();
      if (audioTracks.length === 0) return;

      detachAudioAnalyser(key);

      const AudioCtx =
        typeof window !== "undefined"
          ? window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
          : null;
      if (!AudioCtx) return;

      const context = new AudioCtx();
      const analyser = context.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.3;
      const source = context.createMediaStreamSource(stream);
      source.connect(analyser);

      audioAnalysersRef.current[key] = { context, analyser, source };
    } catch (err) {
      console.warn(`[WebAudio] Could not attach analyser for ${key}:`, err);
    }
  };

  const detachAudioAnalyser = (key: string) => {
    const item = audioAnalysersRef.current[key];
    if (item) {
      try {
        item.source.disconnect();
        item.analyser.disconnect();
        item.context.close().catch(() => {});
      } catch {
        // ignore
      }
      delete audioAnalysersRef.current[key];
    }
  };

  // Helper to process queued ICE candidates once remoteDescription is set
  const processQueuedCandidates = async (socketId: string) => {
    const peerConnection = peerConnectionsRef.current[socketId];
    const queue = iceCandidatesQueueRef.current[socketId];
    if (peerConnection && queue?.length > 0) {
      await Promise.all(
        queue.map(async (cand) => {
          if (cand?.candidate) {
            try {
              await peerConnection.addIceCandidate(cand);
            } catch (e) {
              console.error("Error adding queued ICE candidate:", e);
            }
          }
        })
      );
      delete iceCandidatesQueueRef.current[socketId];
    }
  };

  useEffect(() => {
    let isCancelled = false;
    let acquiredStream: MediaStream | null = null;
    let activeSocket: Socket | null = null;

    // Helper to generate a fallback canvas video stream
    const createFallbackCanvasStream = (label: string, subtitle: string, audioStream?: MediaStream | null): MediaStream => {
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 360;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#0f172a";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = "#6366f1";
        ctx.beginPath();
        ctx.arc(320, 140, 45, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.font = "bold 32px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText((label || "U")[0].toUpperCase(), 320, 140);
        ctx.font = "16px sans-serif";
        ctx.fillStyle = "#94a3b8";
        ctx.fillText(label || "User", 320, 210);
        ctx.font = "14px sans-serif";
        ctx.fillStyle = "#f59e0b";
        ctx.fillText(subtitle, 320, 240);
      }
      const canvasStream = (canvas as any).captureStream ? (canvas as any).captureStream(15) : null;
      const videoTrack = canvasStream?.getVideoTracks()[0];
      const combinedTracks: MediaStreamTrack[] = videoTrack ? [videoTrack] : [];
      if (audioStream) {
        audioStream.getAudioTracks().forEach((t) => combinedTracks.push(t));
      }
      return new MediaStream(combinedTracks);
    };

    // 1. Fetch Local Stream with fallback if camera is locked or mediaDevices is unavailable (e.g. insecure HTTP)
    const acquireUserMedia = async (): Promise<MediaStream> => {
      if (localStreamRef.current && localStreamRef.current.getTracks().some((t) => t.readyState === "live")) {
        return localStreamRef.current;
      }

      if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
        console.warn("navigator.mediaDevices.getUserMedia is unavailable (insecure HTTP context or unsupported). Using canvas fallback.");
        return createFallbackCanvasStream(effectiveName || "Guest", "(Camera disabled by browser on HTTP)");
      }

      // Step 1: Try HD front-facing camera with ideal audio
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: "user" },
            width: { ideal: 1280 },
            height: { ideal: 720 },
            frameRate: { ideal: 30 },
          },
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
      } catch (hdErr: any) {
        console.warn("HD video constraints rejected, falling back to standard mobile video:", hdErr?.name);
      }

      // Step 2: Try relaxed front-facing video constraints (essential for mobile devices)
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "user" } },
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
      } catch (stdErr: any) {
        console.warn("Standard video constraints rejected, attempting generic video fallback:", stdErr?.name);
      }

      // Step 3: Try generic video: true, audio: true
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: true,
          audio: true,
        });
      } catch (genErr: any) {
        console.warn("Generic video access failed, attempting audio-only fallback:", genErr?.name);
      }

      // Step 4: Fallback to audio-only if video is blocked or unavailable
      let audioStream: MediaStream | null = null;
      try {
        audioStream = await navigator.mediaDevices.getUserMedia({
          video: false,
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
      } catch (audioErr) {
        console.warn("Audio-only access also unavailable:", audioErr);
      }

      return createFallbackCanvasStream(
        effectiveName || "Guest",
        "(Camera permission denied or unavailable)",
        audioStream
      );
    };

    const handleDeviceChange = () => {
      void refreshDeviceList();
    };

    Promise.all([acquireUserMedia(), fetchIceServers()])
      .then(([stream, iceServers]) => {
        if (isCancelled) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }

        iceServersRef.current = iceServers;
        acquiredStream = stream;
        setLocalStream(stream);
        localStreamRef.current = stream;

        // Record which devices are active, then list all available ones
        setSelectedVideoDeviceId(stream.getVideoTracks()[0]?.getSettings().deviceId || "");
        setSelectedAudioDeviceId(stream.getAudioTracks()[0]?.getSettings().deviceId || "");
        void refreshDeviceList();
        if (typeof navigator !== "undefined" && navigator.mediaDevices?.addEventListener) {
          navigator.mediaDevices.addEventListener("devicechange", handleDeviceChange);
        }

        // If user is in the Green Room lobby, do not connect to socket or join room yet (BUG-005)
        if (!isJoined) {
          return;
        }

        // 2. Connect to Socket Server
        let socketUrl = process.env.NEXT_PUBLIC_SOCKET_URL || "http://localhost:5000";
        if (typeof window !== "undefined") {
          const hostname = window.location.hostname;
          const isSecure = window.location.protocol === "https:";

          // If accessed on a non-localhost host (mobile device on LAN, ngrok tunnel, domain, etc.)
          if (hostname !== "localhost" && hostname !== "127.0.0.1") {
            if (socketUrl.includes("localhost") || socketUrl.includes("127.0.0.1")) {
              if (isSecure) {
                socketUrl = window.location.origin;
              } else if (/^[\d.]+$/.test(hostname)) {
                socketUrl = `${window.location.protocol}//${hostname}:5000`;
              }
            }
          }
        }
        const token = typeof window !== "undefined" ? localStorage.getItem("accessToken") : null;
        const socket = io(socketUrl, {
          transports: ["websocket", "polling"],
          auth: { token, guestName: effectiveName },
          extraHeaders: { "ngrok-skip-browser-warning": "true" },
        });
        activeSocket = socket;
        socketRef.current = socket;
        setSocketInstance(socket);

        // Join room once connected
        socket.on("connect", () => {
          // On (re)connect we have a new socket id and the server already sent user-left for the
          // old one, so every existing peer connection is dead on the other side. Rebuild them all.
          Object.keys(peerConnectionsRef.current).forEach((peerSocketId) => {
            closePeerConnection(peerSocketId);
          });
          iceCandidatesQueueRef.current = {};

          socket.emit("join-room", {
            roomId,
            name: effectiveName,
            isVideoMuted: isVideoMutedRef.current,
            isAudioMuted: isAudioMutedRef.current,
          });
        });

        socket.on("meeting-ended", ({ message }: { message: string }) => {
          setKickedFromRoom(true);
          showHostNotification(message || "The meeting was ended by the host.");
          if (localStreamRef.current) {
            localStreamRef.current.getTracks().forEach((t) => t.stop());
          }
          cameraTrackRef.current?.stop();
          socket.disconnect();
        });

        socket.on("connect_error", (err) => {
          console.error("[Socket] Handshake / authentication error:", err.message);
        });

        socket.on("rate-limit", ({ action, message }: { action: string; message: string }) => {
          console.warn(`[Socket Rate Limit] ${action}: ${message}`);
        });

        socket.on("room-not-found", () => {
          setRoomNotFound(true);
        });

        socket.on("room-full", () => {
          setRoomFull(true);
        });

        socket.on("room-info", ({ isHost: hostFlag, isLocked }: { isHost: boolean; isLocked: boolean }) => {
          setIsHost(hostFlag);
          setIsRoomLocked(isLocked);
        });

        socket.on("room-locked", () => {
          setRoomLockedError(true);
        });

        socket.on("room-lock-changed", ({ isLocked }: { isLocked: boolean }) => {
          setIsRoomLocked(isLocked);
        });

        socket.on("muted-by-host", ({ message }: { message: string }) => {
          if (localStreamRef.current) {
            const audioTrack = localStreamRef.current.getAudioTracks()[0];
            if (audioTrack) {
              audioTrack.enabled = false;
            }
          }
          setIsAudioMuted(true);
          isAudioMutedRef.current = true;
          setSpeakingMap((prev) => ({ ...prev, local: false }));
          showHostNotification(message || "You were muted by the meeting host", 5000);
        });

        socket.on("kicked-by-host", ({ message }: { message: string }) => {
          setKickedFromRoom(true);
          showHostNotification(message || "You were removed from the meeting by the host");
          if (localStreamRef.current) {
            localStreamRef.current.getTracks().forEach((t) => t.stop());
          }
          cameraTrackRef.current?.stop();
          socket.disconnect();
        });

        socket.on(
          "peer-hand-toggled",
          ({ socketId, userId: uId, name: uName, isRaised }: { socketId: string; userId: string; name: string; isRaised: boolean }) => {
            setRaisedHands((prev) => toggleRaisedHandUser(prev, socketId, uId, uName, isRaised));
          }
        );

        socket.on("reaction-received", (reaction: FloatingReaction) => {
          setReactions((prev) => [...prev, reaction]);
          scheduleReactionRemoval(reaction.id);
        });

        socket.on("user-name-updated", ({ socketId, name: newName }: { socketId: string; name: string }) => {
          setPeers((prev) => updatePeerDisplayName(prev, socketId, newName));
          setPresenceList((prev) => updatePeerDisplayName(prev, socketId, newName));
        });

        socket.on("peer-screen-share", ({ socketId, isSharing }: { socketId: string; isSharing: boolean }) => {
          setScreenSharingPeers((prev) => updateScreenSharingPeers(prev, socketId, isSharing));
          if (isSharing) {
            setPeerMediaStatus((prev) => ({
              ...prev,
              [socketId]: {
                ...prev[socketId],
                isVideoMuted: false,
              },
            }));
          }
        });

        // Server replays persisted chat history right after join, so a
        // page refresh doesn't lose prior messages in this room.
        socket.on("chat-history", ({ messages: history }: { messages: { userId?: string; name?: string; message: string; at: number }[] }) => {
          setMessages(
            history.map((m) => ({ ...m, isLocal: m.userId === effectiveUserId }))
          );
        });

        // Real-Time Waiting Room Listeners
        socket.on("waiting-room-pending", ({ message }: { message: string }) => {
          setIsWaitingForAdmission(true);
          setWaitingRoomPendingMessage(message || "Waiting for host to admit you...");
        });

        socket.on("admitted-by-host", () => {
          setIsWaitingForAdmission(false);
          setWaitingRoomPendingMessage(null);
          socket.emit("join-room", {
            roomId,
            name: effectiveName,
            isVideoMuted: isVideoMutedRef.current,
            isAudioMuted: isAudioMutedRef.current,
          });
        });

        socket.on("denied-by-host", ({ message }: { message: string }) => {
          setIsWaitingForAdmission(false);
          setKickedFromRoom(true);
          showHostNotification(message || "Your request to join was declined by the host.");
        });

        socket.on(
          "waiting-queue-update",
          ({ queue, isWaitingRoomEnabled: isEnabled }: { queue: WaitingGuest[]; isWaitingRoomEnabled: boolean }) => {
            setWaitingGuestsQueue(queue || []);
            setIsWaitingRoomEnabled(Boolean(isEnabled));
          }
        );

        socket.on("waiting-room-status-changed", ({ isEnabled }: { isEnabled: boolean }) => {
          setIsWaitingRoomEnabled(Boolean(isEnabled));
        });

        socket.on("waiting-guest-knock", (guest: WaitingGuest) => {
          setWaitingGuestsQueue((prev) => [...prev.filter((g) => g.socketId !== guest.socketId), guest]);
          showHostNotification(`🔔 ${guest.name || "A guest"} is waiting to enter the room`, 6000);
        });

        // Real-Time Multiplayer Polls Listeners
        socket.on("room-polls-history", ({ polls: incomingPolls }: { polls: PollItem[] }) => {
          setPolls(incomingPolls || []);
        });

        socket.on("poll-created", (newPoll: PollItem) => {
          setPolls((prev) => [newPoll, ...prev.filter((p) => p.id !== newPoll.id)]);
        });

        socket.on("poll-updated", (updatedPoll: PollItem) => {
          setPolls((prev) => prev.map((p) => (p.id === updatedPoll.id ? updatedPoll : p)));
        });

        // Real-Time Shared Meeting Notes Listeners
        socket.on("notes-history", ({ notes }: { notes: string }) => {
          if (notes) setSharedNotes(notes);
        });

        socket.on("notes-updated", ({ notes, updatedBy }: { notes: string; updatedBy: string }) => {
          setSharedNotes(notes);
          setNotesUpdatedBy(updatedBy);
        });

        // 3. Handle Room users & Presence
        socket.on("room-users", async ({ users }: { users: (PresenceUser & { isVideoMuted?: boolean; isAudioMuted?: boolean })[] }) => {
          // Filter out self and deduplicate by userId
          const filteredUsers: PresenceUser[] = [];
          const seen = new Set<string>();
          const initialMediaStatus: { [socketId: string]: PeerMediaState } = {};
          for (const u of users) {
            if (u.socketId) {
              peerDetailsRef.current[u.socketId] = { userId: u.userId, name: u.name, isHost: u.isHost };
              initialMediaStatus[u.socketId] = {
                isVideoMuted: Boolean(u.isVideoMuted),
                isAudioMuted: Boolean(u.isAudioMuted),
              };
            }
            if (u.userId !== effectiveUserId && !seen.has(u.userId)) {
              seen.add(u.userId);
              filteredUsers.push(u);
            }
          }
          setPresenceList(filteredUsers);
          setPeerMediaStatus((prev) => ({ ...prev, ...initialMediaStatus }));

          // The newly joined user initiates the peer connection with all existing peers
          await Promise.all(
            filteredUsers.map((existingUser) =>
              initiateCall(existingUser.socketId, existingUser.userId, existingUser.name, localStreamRef.current ?? stream)
            )
          );
        });

        socket.on("user-joined", (joinedUser: PresenceUser & { isVideoMuted?: boolean; isAudioMuted?: boolean }) => {
          // Never add self to presence list
          if (joinedUser.userId === effectiveUserId) return;

          if (joinedUser.socketId) {
            peerDetailsRef.current[joinedUser.socketId] = {
              userId: joinedUser.userId,
              name: joinedUser.name,
              isHost: joinedUser.isHost,
            };
            setPeerMediaStatus((prev) => ({
              ...prev,
              [joinedUser.socketId]: {
                isVideoMuted: Boolean(joinedUser.isVideoMuted),
                isAudioMuted: Boolean(joinedUser.isAudioMuted),
              },
            }));
          }
          setPresenceList((prev) => addPeerToList(prev, joinedUser));
          if (joinedUser.name) {
            setPeers((prev) => updatePeerDetails(prev, joinedUser.socketId, joinedUser.userId, joinedUser.name, joinedUser.isHost));
          }
        });

        socket.on(
          "peer-media-status",
          ({
            socketId,
            isVideoMuted: remoteVideoMuted,
            isAudioMuted: remoteAudioMuted,
          }: {
            socketId: string;
            isVideoMuted?: boolean;
            isAudioMuted?: boolean;
          }) => {
            if (!socketId) return;
            setPeerMediaStatus((prev) => ({
              ...prev,
              [socketId]: {
                ...prev[socketId],
                ...(remoteVideoMuted !== undefined ? { isVideoMuted: remoteVideoMuted } : {}),
                ...(remoteAudioMuted !== undefined ? { isAudioMuted: remoteAudioMuted } : {}),
              },
            }));
          }
        );

        socket.on("user-left", ({ socketId, userId }: { socketId: string; userId?: string }) => {
          // Remove from presence list
          setPresenceList((prev) => removePeerFromList(prev, socketId, userId));
          // Remove from hand raise queue and screen sharing set if present
          setRaisedHands((prev) => removeHandRaisedBySocket(prev, socketId));
          setScreenSharingPeers((prev) => {
            const next = new Set(prev);
            next.delete(socketId);
            return next;
          });
          setPeerMediaStatus((prev) => {
            const next = { ...prev };
            delete next[socketId];
            return next;
          });
          // Remove peer connection and stream
          closePeerConnection(socketId);
        });

        // 4. WebRTC Signaling Listeners
        socket.on(
          "offer",
          async ({
            from,
            offer,
            userId: offerUserId,
            name: offerName,
          }: {
            from: string;
            offer: RTCSessionDescriptionInit;
            userId?: string;
            name?: string;
          }) => {
            if (!peerRolesRef.current[from]) {
              peerRolesRef.current[from] = "answerer";
            }
            if (from) {
              peerDetailsRef.current[from] = {
                ...peerDetailsRef.current[from],
                userId: offerUserId || peerDetailsRef.current[from]?.userId,
                name: offerName || peerDetailsRef.current[from]?.name,
              };
            }
            if (offerUserId || offerName) {
              setPeers((prev) => updatePeerDetails(prev, from, offerUserId, offerName));
              setPresenceList((prev) => updatePresenceOnSignaling(prev, from, offerUserId, offerName));
            }
            try {
              // Offer collision ("glare"): both sides sent offers at once. The polite peer
              // (higher socket id) rolls back and answers; the impolite one ignores the offer.
              const existingPc = peerConnectionsRef.current[from];
              if (existingPc && existingPc.signalingState !== "stable") {
                const isPolite = (socket.id ?? "") > from;
                if (!isPolite) return;
                await existingPc.setLocalDescription({ type: "rollback" });
                peerRolesRef.current[from] = "answerer";
              }

              const peerConnection = createPeerConnection(from, localStreamRef.current ?? stream, offerUserId, offerName);
              await peerConnection.setRemoteDescription(new RTCSessionDescription(offer));

              const answer = await peerConnection.createAnswer();
              await peerConnection.setLocalDescription(answer);

              // Apply queued candidates after setting answer local description
              await processQueuedCandidates(from);

              socket.emit("answer", {
                to: from,
                answer,
                userId: effectiveUserId,
                name: effectiveName,
              });
            } catch (err) {
              console.error(`[WebRTC] Failed to handle offer from ${from}:`, err);
            }
          }
        );

        socket.on(
          "answer",
          async ({
            from,
            answer,
            userId: ansUserId,
            name: ansName,
          }: {
            from: string;
            answer: RTCSessionDescriptionInit;
            userId?: string;
            name?: string;
          }) => {
            const peerConnection = peerConnectionsRef.current[from];
            if (peerConnection && peerConnection.signalingState === "have-local-offer") {
              try {
                await peerConnection.setRemoteDescription(new RTCSessionDescription(answer));
                await processQueuedCandidates(from);
              } catch (err) {
                console.error(`[WebRTC] Failed to apply answer from ${from}:`, err);
                return;
              }

              if (from) {
                peerDetailsRef.current[from] = {
                ...peerDetailsRef.current[from],
                  userId: ansUserId || peerDetailsRef.current[from]?.userId,
                  name: ansName || peerDetailsRef.current[from]?.name,
                };
              }

              if (ansUserId || ansName) {
                setPeers((prev) => updatePeerDetails(prev, from, ansUserId, ansName));
                setPresenceList((prev) => updatePresenceOnSignaling(prev, from, ansUserId, ansName));
              }
            }
          }
        );

        socket.on(
          "ice-candidate",
          async ({ from, candidate }: { from: string; candidate: RTCIceCandidateInit }) => {
            const peerConnection = peerConnectionsRef.current[from];
            if (peerConnection?.remoteDescription?.type) {
              if (candidate?.candidate) {
                try {
                  await peerConnection.addIceCandidate(candidate);
                } catch (e) {
                  console.error("Error adding direct ICE candidate:", e);
                }
              }
            } else {
              if (!iceCandidatesQueueRef.current[from]) {
                iceCandidatesQueueRef.current[from] = [];
              }
              iceCandidatesQueueRef.current[from].push(candidate);
            }
          }
        );

        socket.on(
          "chat-message",
          ({ userId: fromUserId, name, message, at }: { userId?: string; name?: string; message: string; at: number }) => {
            playChatChime();
            setMessages((prev) => [
              ...prev,
              { userId: fromUserId, name, message, at, isLocal: false },
            ]);
          }
        );
      })
      .catch((err) => {
        console.error("Accessing media devices failed:", err);
      });

    // Cleanup on unmount
    return () => {
      isCancelled = true;
      if (typeof navigator !== "undefined" && navigator.mediaDevices?.removeEventListener) {
        navigator.mediaDevices.removeEventListener("devicechange", handleDeviceChange);
      }

      if (isJoined) {
        if (acquiredStream) {
          acquiredStream.getTracks().forEach((track) => track.stop());
        }
        if (localStreamRef.current) {
          localStreamRef.current.getTracks().forEach((track) => track.stop());
        }
        cameraTrackRef.current?.stop();
        teardownScreenAudioMix(false);
      }

      Object.keys(peerConnectionsRef.current).forEach((socketId) => {
        closePeerConnection(socketId);
      });

      if (activeSocket) {
        activeSocket.emit("leave-room");
        activeSocket.disconnect();
      }
      if (socketRef.current && socketRef.current !== activeSocket) {
        socketRef.current.emit("leave-room");
        socketRef.current.disconnect();
      }
      socketRef.current = null;
      setSocketInstance(null);
      iceCandidatesQueueRef.current = {};
      peerDetailsRef.current = {};
      Object.keys(audioAnalysersRef.current).forEach((key) => {
        detachAudioAnalyser(key);
      });
    };
  }, [roomId, user, isJoined]);

  // Unmount-only: always release camera/mic, including when the user leaves from the
  // Green Room lobby (the main effect keeps the stream across the lobby -> join transition).
  useEffect(() => {
    return () => {
      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      cameraTrackRef.current?.stop();
      teardownScreenAudioMix(false);
      if (hostNotificationTimerRef.current) clearTimeout(hostNotificationTimerRef.current);
      localStreamRef.current = null;
    };
  }, []);

  // Hook audio analyser to localStream
  useEffect(() => {
    if (localStream) {
      attachAudioAnalyser("local", localStream);
    }
    return () => {
      detachAudioAnalyser("local");
    };
  }, [localStream]);

  // Hook audio analysers to remote peer streams
  useEffect(() => {
    peers.forEach((peer) => {
      if (peer.stream && !audioAnalysersRef.current[peer.socketId]) {
        attachAudioAnalyser(peer.socketId, peer.stream);
      }
    });

    const currentSockets = new Set(peers.map((p) => p.socketId));
    Object.keys(audioAnalysersRef.current).forEach((key) => {
      if (key !== "local" && !currentSockets.has(key)) {
        detachAudioAnalyser(key);
      }
    });
  }, [peers]);

  // Periodic active speaker volume detection (every 120ms)
  useEffect(() => {
    const buffer = new Uint8Array(128);
    const interval = setInterval(() => {
      const activeAnalysers = audioAnalysersRef.current;
      const updates: { [id: string]: boolean } = {};

      for (const [key, item] of Object.entries(activeAnalysers)) {
        if (key === "local" && isAudioMutedRef.current) {
          updates[key] = false;
          continue;
        }
        try {
          if (item.context.state === "suspended") {
            item.context.resume().catch(() => {});
          }
          item.analyser.getByteFrequencyData(buffer);
          let sum = 0;
          for (const val of buffer) {
            sum += val;
          }
          const avg = sum / buffer.length;
          // Voice threshold
          updates[key] = avg > 14;
        } catch {
          updates[key] = false;
        }
      }

      setSpeakingMap((prev) => {
        let changed = false;
        for (const [k, v] of Object.entries(updates)) {
          if (prev[k] !== v) {
            changed = true;
            break;
          }
        }
        return changed ? { ...prev, ...updates } : prev;
      });
    }, 120);

    return () => clearInterval(interval);
  }, []);

  // Periodic WebRTC Network Quality stats poll (every 2.5s)
  useEffect(() => {
    const interval = setInterval(async () => {
      const pcs = peerConnectionsRef.current;
      const statsMap: { [socketId: string]: NetworkQualityStats } = {};

      await Promise.all(
        Object.entries(pcs).map(async ([socketId, pc]) => {
          if (!pc) return;
          try {
            const stats = await pc.getStats();
            let rttMs = 0;
            let packetsLost = 0;
            let packetsReceived = 0;

            stats.forEach((report) => {
              if (report.type === "candidate-pair" && (report.nominated || report.state === "succeeded")) {
                if (typeof report.currentRoundTripTime === "number") {
                  rttMs = Math.round(report.currentRoundTripTime * 1000);
                }
              }
              if (report.type === "inbound-rtp") {
                if (typeof report.packetsLost === "number") packetsLost += report.packetsLost;
                if (typeof report.packetsReceived === "number") packetsReceived += report.packetsReceived;
              }
            });

            const total = packetsLost + packetsReceived;
            const packetLossPercent = total > 0 ? Math.round((packetsLost / total) * 100) : 0;
            const connState = pc.connectionState || pc.iceConnectionState || "connected";
            const isReconnecting =
              connState === "connecting" ||
              pc.iceConnectionState === "checking" ||
              pc.iceConnectionState === "disconnected";

            let quality: "good" | "fair" | "poor" = "good";
            if (rttMs > 300 || packetLossPercent > 5) {
              quality = "poor";
            } else if (rttMs > 150 || packetLossPercent > 2) {
              quality = "fair";
            }

            statsMap[socketId] = {
              quality,
              rttMs,
              packetLossPercent,
              connectionState: connState,
              isReconnecting,
            };
          } catch {
            // ignore closed connection
          }
        })
      );

      setNetworkQuality(statsMap);
    }, 2500);

    return () => clearInterval(interval);
  }, []);

  // Initiate an RTC connection with an existing peer (from the room-users list)
  const initiateCall = async (
    targetSocketId: string,
    targetUserId: string,
    targetName: string | undefined,
    stream: MediaStream
  ) => {
    peerRolesRef.current[targetSocketId] = "offerer";
    const peerConnection = createPeerConnection(targetSocketId, stream, targetUserId, targetName);

    const offer = await peerConnection.createOffer();
    await peerConnection.setLocalDescription(offer);

    socketRef.current?.emit("offer", {
      to: targetSocketId,
      offer,
      userId: user?.id,
      name: user?.name,
    });
  };

  const MAX_ICE_RESTART_ATTEMPTS = 5;

  // Re-negotiates a stuck/failed connection by having the original offerer
  // generate a fresh offer with iceRestart, gathering new ICE candidates.
  // The answerer's existing "offer" handler already treats this like any
  // other offer, so no special handling is needed on that side. Retries use
  // exponential backoff and give up after MAX_ICE_RESTART_ATTEMPTS, since a
  // persistently broken TURN path (e.g. UDP blocked on the network, or the
  // TURN server itself being unreachable) will never succeed no matter how
  // many times we retry, and hammering it instantly forever just wastes
  // TURN quota and spams the signaling server.
  const restartIce = (peerSocketId: string, peerConnection: RTCPeerConnection) => {
    if (peerRolesRef.current[peerSocketId] !== "offerer") return;

    const attempts = iceRestartAttemptsRef.current[peerSocketId] || 0;
    if (attempts >= MAX_ICE_RESTART_ATTEMPTS) {
      console.error(
        `❌ [WebRTC] Giving up on ${peerSocketId} after ${attempts} failed ICE restarts — the TURN relay appears unreachable from this network. Check about:webrtc / chrome://webrtc-internals for the exact candidate-pair failure.`
      );
      return;
    }

    clearTimeout(iceRestartTimeoutRef.current[peerSocketId]);
    iceRestartAttemptsRef.current[peerSocketId] = attempts + 1;
    const delay = Math.min(1000 * 2 ** attempts, 15000);

    iceRestartTimeoutRef.current[peerSocketId] = setTimeout(async () => {
      // The connection may have recovered on its own during the backoff delay.
      if (peerConnection.iceConnectionState !== "failed") return;
      try {
        console.warn(
          `🔄 [WebRTC] Attempting ICE restart (${attempts + 1}/${MAX_ICE_RESTART_ATTEMPTS}) for ${peerSocketId}`
        );
        const offer = await peerConnection.createOffer({ iceRestart: true });
        await peerConnection.setLocalDescription(offer);
        socketRef.current?.emit("offer", {
          to: peerSocketId,
          offer,
          userId: user?.id,
          name: user?.name,
        });
      } catch (err) {
        console.error(`ICE restart failed for ${peerSocketId}:`, err);
      }
    }, delay);
  };

  // Helper to create and configure an RTCPeerConnection
  const createPeerConnection = (
    peerSocketId: string,
    stream: MediaStream,
    peerUserId?: string,
    peerName?: string
  ): RTCPeerConnection => {
    if (peerUserId || peerName) {
      peerDetailsRef.current[peerSocketId] = {
        ...peerDetailsRef.current[peerSocketId],
        userId: peerUserId || peerDetailsRef.current[peerSocketId]?.userId,
        name: peerName || peerDetailsRef.current[peerSocketId]?.name,
      };
    }

    // If connection already exists, return it
    if (peerConnectionsRef.current[peerSocketId]) {
      return peerConnectionsRef.current[peerSocketId];
    }

    const peerConnection = new RTCPeerConnection({ iceServers: iceServersRef.current });
    peerConnectionsRef.current[peerSocketId] = peerConnection;

    // Add local tracks to the connection
    stream.getTracks().forEach((track) => {
      peerConnection.addTrack(track, stream);
    });
    const activeMix = screenAudioMixRef.current;
    if (activeMix) {
      const mixedTrack = activeMix.destination.stream.getAudioTracks()[0];
      const audioSender = peerConnection.getSenders().find((s) => s.track?.kind === "audio");
      if (mixedTrack && audioSender) void audioSender.replaceTrack(mixedTrack);
    }

    // Add connection state logging
    peerConnection.onconnectionstatechange = () => {
      console.log(`📡 [WebRTC] Connection state (${peerSocketId}): ${peerConnection.connectionState}`);
    };

    peerConnection.oniceconnectionstatechange = () => {
      console.log(`🧊 [WebRTC] ICE connection state (${peerSocketId}): ${peerConnection.iceConnectionState}`);
      if (peerConnection.iceConnectionState === "connected" || peerConnection.iceConnectionState === "completed") {
        iceRestartAttemptsRef.current[peerSocketId] = 0;
      }
      if (peerConnection.iceConnectionState === "failed") {
        restartIce(peerSocketId, peerConnection);
      }
    };

    // Handle ICE candidates
    peerConnection.onicecandidate = (event) => {
      if (event.candidate) {
        socketRef.current?.emit("ice-candidate", {
          to: peerSocketId,
          candidate: event.candidate,
        });
      }
    };

    // When remote track is received
    peerConnection.ontrack = (event) => {
      console.log(`🎥 [WebRTC] Remote track received (${event.track.kind}) from ${peerSocketId}`);
      const remoteStream =
        event.streams?.[0] ?? new MediaStream([event.track]);

      const details = peerDetailsRef.current[peerSocketId];
      const effectiveUserId = peerUserId || details?.userId || "";
      const effectiveName = peerName || details?.name;

      if (event.track.kind === "video" && isLowBandwidthModeRef.current) {
        event.track.enabled = false;
      }

      setPeers((prev) => {
        const existingPeerIndex = prev.findIndex(
          (p) => p.socketId === peerSocketId || (effectiveUserId && p.userId === effectiveUserId)
        );

        if (existingPeerIndex !== -1) {
          const existingPeer = prev[existingPeerIndex];
          if (event.track && !existingPeer?.stream?.getTracks().some((t) => t.id === event.track.id)) {
            existingPeer.stream.addTrack(event.track);
          }
          // Create fresh MediaStream instance with all tracks so React reference checks trigger re-renders
          const freshStream = new MediaStream(existingPeer.stream.getTracks());
          const updatedPeers = [...prev];
          updatedPeers[existingPeerIndex] = {
            ...existingPeer,
            socketId: peerSocketId,
            userId: effectiveUserId || existingPeer.userId,
            name: effectiveName || existingPeer.name,
            stream: freshStream,
          };
          return updatedPeers;
        }

        return [
          ...prev,
          {
            socketId: peerSocketId,
            userId: effectiveUserId,
            name: effectiveName,
            stream: remoteStream,
            // From room-users/user-joined, so newcomers see the Host badge on the host's tile.
            isHost: details?.isHost,
          },
        ];
      });
    };

    return peerConnection;
  };

  // Helper to close a specific Peer Connection
  const closePeerConnection = (socketId: string) => {
    const peerConnection = peerConnectionsRef.current[socketId];
    if (peerConnection) {
      peerConnection.close();
      delete peerConnectionsRef.current[socketId];
    }
    delete peerRolesRef.current[socketId];
    delete iceRestartAttemptsRef.current[socketId];
    clearTimeout(iceRestartTimeoutRef.current[socketId]);
    delete iceRestartTimeoutRef.current[socketId];
    delete peerDetailsRef.current[socketId];
    detachAudioAnalyser(socketId);
    setPeers((prev) => prev.filter((p) => p.socketId !== socketId));
    setSpeakingMap((prev) => {
      const next = { ...prev };
      delete next[socketId];
      return next;
    });
    setNetworkQuality((prev) => {
      const next = { ...prev };
      delete next[socketId];
      return next;
    });
  };

  // List available cameras/microphones (labels only populate after permission is granted)
  const refreshDeviceList = async () => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
      setVideoDevices([]);
      setAudioDevices([]);
      return;
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();

      const videoInputs = devices
        .filter((d) => d.kind === "videoinput")
        .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Camera ${i + 1}` }));

      const audioInputs = devices
        .filter((d) => d.kind === "audioinput")
        .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Microphone ${i + 1}` }));

      setVideoDevices(videoInputs);
      setAudioDevices(audioInputs);
    } catch (e) {
      console.warn("Failed to enumerate devices:", e);
      setVideoDevices([]);
      setAudioDevices([]);
    }
  };

  // Switch the active camera or microphone mid-call, swapping the track on
  // the local stream and on every existing peer connection via replaceTrack
  // (avoids renegotiating offer/answer for every peer).
  const switchDevice = async (kind: "video" | "audio", deviceId: string) => {
    if (!localStreamRef.current) return;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) return;

    const constraints: MediaStreamConstraints =
      kind === "video"
        ? { video: { deviceId: { exact: deviceId } } }
        : {
            audio: {
              deviceId: { exact: deviceId },
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
          };

    const newStream = await navigator.mediaDevices.getUserMedia(constraints);
    const newTrack =
      kind === "video" ? newStream.getVideoTracks()[0] : newStream.getAudioTracks()[0];

    if (!newTrack) return;

    const oldTracks =
      kind === "video"
        ? localStreamRef.current.getVideoTracks()
        : localStreamRef.current.getAudioTracks();

    oldTracks.forEach((track) => {
      track.stop();
      localStreamRef.current?.removeTrack(track);
    });

    newTrack.enabled = kind === "video" ? !isVideoMutedRef.current : !isAudioMutedRef.current;
    localStreamRef.current.addTrack(newTrack);

    // While presenting with screen audio, peers receive the MIX: rewire the mic input instead.
    const mix = kind === "audio" ? screenAudioMixRef.current : null;
    if (mix) {
      mix.micSource?.disconnect();
      mix.micSource = mix.context.createMediaStreamSource(new MediaStream([newTrack]));
      mix.micSource.connect(mix.destination);
    } else {
      Object.values(peerConnectionsRef.current).forEach((peerConnection) => {
        const sender = peerConnection
          .getSenders()
          .find((s) => s.track?.kind === newTrack.kind);
        void sender?.replaceTrack(newTrack);
      });
    }

    // New stream object so the local preview and the speaking-detector re-attach to the new track.
    const refreshedStream = new MediaStream(localStreamRef.current.getTracks());
    localStreamRef.current = refreshedStream;
    setLocalStream(refreshedStream);

    if (kind === "video") {
      setSelectedVideoDeviceId(deviceId);
    } else {
      setSelectedAudioDeviceId(deviceId);
    }
  };

  const switchCamera = (deviceId: string) => switchDevice("video", deviceId);
  const switchMicrophone = (deviceId: string) => switchDevice("audio", deviceId);

  // Swap the outgoing video track for a screen-share capture, reusing the
  // same replaceTrack approach as switchDevice (no renegotiation needed).
  // The original camera track is kept (not stopped) so stopScreenShare can
  // restore it without another getUserMedia prompt.
  const startScreenShare = async () => {
    if (isScreenSharingRef.current) return;

    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getDisplayMedia) {
      console.warn("getDisplayMedia is not supported in this browser environment.");
      alert("Screen sharing is not supported by your current browser or device.");
      return;
    }

    try {
      const isSafari =
        typeof navigator !== "undefined" &&
        /^((?!chrome|android).)*safari/i.test(navigator.userAgent);

      let screenStream: MediaStream;
      if (isSafari) {
        // Safari (iOS & macOS) rejects display audio constraints with NotSupportedError
        screenStream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
        });
      } else {
        try {
          screenStream = await navigator.mediaDevices.getDisplayMedia({
            video: { cursor: "always" } as any,
            audio: true,
          });
        } catch (audioErr: any) {
          if (audioErr?.name === "NotAllowedError") {
            return;
          }
          screenStream = await navigator.mediaDevices.getDisplayMedia({
            video: true,
          });
        }
      }

      const screenTrack = screenStream.getVideoTracks()[0];
      if (!screenTrack) return;

      screenTrack.enabled = true;

      if (!localStreamRef.current) {
        localStreamRef.current = new MediaStream();
      }

      const currentVideoTrack = localStreamRef.current.getVideoTracks()[0];
      cameraTrackRef.current = currentVideoTrack ?? null;

      if (currentVideoTrack) {
        localStreamRef.current.removeTrack(currentVideoTrack);
      }
      localStreamRef.current.addTrack(screenTrack);

      // Re-instantiate localStream so React updates VideoFeed srcObject
      const updatedLocalStream = new MediaStream(localStreamRef.current.getTracks());
      localStreamRef.current = updatedLocalStream;
      setLocalStream(updatedLocalStream);

      // Replace video track on all existing peer connections
      Object.values(peerConnectionsRef.current).forEach((peerConnection) => {
        const sender =
          peerConnection.getSenders().find((s) => s.track?.kind === "video") ||
          peerConnection.getSenders().find((s) => !s.track);
        if (sender) {
          void sender.replaceTrack(screenTrack);
        } else {
          peerConnection.addTrack(screenTrack, localStreamRef.current!);
        }
      });

      // Save muted state and un-mute video so screen is immediately visible
      wasVideoMutedBeforeScreenShareRef.current = isVideoMutedRef.current;
      setIsVideoMuted(false);

      // Broadcast presenting state to all peers in the room
      socketRef.current?.emit("screen-share-status", { isSharing: true });
      socketRef.current?.emit("media-status-change", {
        isVideoMuted: false,
        isAudioMuted: isAudioMutedRef.current,
      });

      // Send the shared screen's sound too (e.g. a video being presented), mixed with the mic.
      const screenAudioTracks = screenStream.getAudioTracks();
      if (screenAudioTracks.length > 0) {
        try {
          const context = new AudioContext();
          const destination = context.createMediaStreamDestination();
          context.createMediaStreamSource(new MediaStream(screenAudioTracks)).connect(destination);
          const micTrack = localStreamRef.current.getAudioTracks()[0];
          const micSource = micTrack ? context.createMediaStreamSource(new MediaStream([micTrack])) : null;
          micSource?.connect(destination);
          const mixedTrack = destination.stream.getAudioTracks()[0];
          screenAudioMixRef.current = { context, destination, micSource, screenAudioTracks };
          Object.values(peerConnectionsRef.current).forEach((pc) => {
            const sender = pc.getSenders().find((s) => s.track?.kind === "audio");
            void sender?.replaceTrack(mixedTrack);
          });
        } catch (mixErr) {
          console.warn("Could not share screen audio:", mixErr);
          screenAudioTracks.forEach((t) => t.stop());
        }
      }

      // Revert automatically if the user stops sharing via the browser's own UI
      screenTrack.onended = () => {
        stopScreenShare();
      };

      isScreenSharingRef.current = true;
      setIsScreenSharing(true);
    } catch (err: any) {
      if (err?.name !== "NotAllowedError") {
        console.warn("Screen share failed:", err);
      }
    }
  };

  const stopScreenShare = () => {
    // Uses the ref: this also runs from screenTrack.onended, whose closure has stale state.
    if (!localStreamRef.current || !isScreenSharingRef.current) return;
    isScreenSharingRef.current = false;

    const currentVideoTracks = localStreamRef.current.getVideoTracks();
    currentVideoTracks.forEach((t) => {
      if (t.id !== cameraTrackRef.current?.id) {
        t.stop();
        localStreamRef.current?.removeTrack(t);
      }
    });

    teardownScreenAudioMix(true);

    const cameraTrack = cameraTrackRef.current;
    if (cameraTrack) {
      localStreamRef.current.addTrack(cameraTrack);
      Object.values(peerConnectionsRef.current).forEach((peerConnection) => {
        const sender =
          peerConnection.getSenders().find((s) => s.track?.kind === "video") ||
          peerConnection.getSenders().find((s) => !s.track);
        if (sender) {
          void sender.replaceTrack(cameraTrack);
        }
      });
    }
    cameraTrackRef.current = null;

    // Restore previous muted status
    const wasMuted = wasVideoMutedBeforeScreenShareRef.current;
    if (cameraTrack) {
      cameraTrack.enabled = !wasMuted;
    }
    setIsVideoMuted(wasMuted);

    // Re-instantiate localStream so React updates VideoFeed
    const restoredLocalStream = new MediaStream(localStreamRef.current.getTracks());
    localStreamRef.current = restoredLocalStream;
    setLocalStream(restoredLocalStream);

    // Broadcast screen share stopped & media status restored
    socketRef.current?.emit("screen-share-status", { isSharing: false });
    socketRef.current?.emit("media-status-change", {
      isVideoMuted: wasMuted,
      isAudioMuted: isAudioMutedRef.current,
    });
    setIsScreenSharing(false);
  };

  // Hand Raise Toggle
  const toggleRaiseHand = () => {
    setIsLocalHandRaised((prev) => {
      const next = !prev;
      socketRef.current?.emit("toggle-raise-hand", { isRaised: next });
      return next;
    });
  };

  // Emoji Reactions Broadcast
  const sendReaction = (emoji: string) => {
    if (!emoji || !socketRef.current) return;
    const suffix = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : Date.now().toString(36);
    const id = `${Date.now()}-${suffix}`;
    setReactions((prev) => [
      ...prev,
      { id, emoji, fromName: user?.name || "You", fromSocketId: socketRef.current?.id || "local" },
    ]);
    setTimeout(() => {
      setReactions((prev) => prev.filter((r) => r.id !== id));
    }, 3500);
    socketRef.current.emit("send-reaction", { emoji });
  };

  // Host Controls
  const hostToggleLock = () => {
    if (!isHost || !socketRef.current) return;
    socketRef.current.emit("toggle-room-lock");
  };

  const hostMutePeer = (targetSocketId: string) => {
    if (!isHost || !socketRef.current || !targetSocketId) return;
    socketRef.current.emit("host-mute-peer", { targetSocketId });
  };

  const hostMuteAll = () => {
    if (!isHost || !socketRef.current) return;
    socketRef.current.emit("host-mute-all");
  };

  const hostKickPeer = (targetSocketId: string) => {
    if (!isHost || !socketRef.current || !targetSocketId) return;
    socketRef.current.emit("host-kick-peer", { targetSocketId });
  };

  const hostEndMeeting = () => {
    if (!isHost || !socketRef.current) return;
    socketRef.current.emit("host-end-meeting");
  };

  // Sends a chat message to everyone else in the room
  const sendMessage = (message: string) => {
    if (!message.trim() || !socketRef.current) return;

    socketRef.current.emit("chat-message", { message });
    setMessages((prev) => [
      ...prev,
      { userId: effectiveUserId, name: effectiveName, message, at: Date.now(), isLocal: true },
    ]);
  };

  // Control Buttons logic
  const toggleAudio = () => {
    if (localStreamRef.current) {
      const audioTrack = localStreamRef.current.getAudioTracks()[0];
      if (audioTrack) {
        audioTrack.enabled = !audioTrack.enabled;
        const nextMuted = !audioTrack.enabled;
        setIsAudioMuted(nextMuted);
        isAudioMutedRef.current = nextMuted;
        if (nextMuted) {
          setSpeakingMap((prev) => ({ ...prev, local: false }));
        }
        socketRef.current?.emit("media-status-change", {
          isAudioMuted: nextMuted,
          isVideoMuted: isVideoMutedRef.current,
        });
      }
    }
  };

  const toggleVideo = () => {
    if (localStreamRef.current) {
      const videoTrack = localStreamRef.current.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.enabled = !videoTrack.enabled;
        const nextMuted = !videoTrack.enabled;
        setIsVideoMuted(nextMuted);
        socketRef.current?.emit("media-status-change", {
          isVideoMuted: nextMuted,
          isAudioMuted: isAudioMutedRef.current,
        });
      }
    }
  };

  // Low-Bandwidth Mode: Pauses all video tracks to prioritize audio traffic during network congestion
  const toggleLowBandwidthMode = () => {
    setIsLowBandwidthMode((prev) => {
      const nextMode = !prev;
      isLowBandwidthModeRef.current = nextMode;

      // Disable outgoing video track
      if (localStreamRef.current) {
        const videoTrack = localStreamRef.current.getVideoTracks()[0];
        if (videoTrack) {
          // Entering: remember whether the camera was already off. Leaving: restore that, never force it on.
          if (nextMode) {
            wasVideoMutedBeforeLowBandwidthRef.current = isVideoMutedRef.current;
          }
          const nextVideoMuted = nextMode ? true : wasVideoMutedBeforeLowBandwidthRef.current;
          videoTrack.enabled = !nextVideoMuted;
          setIsVideoMuted(nextVideoMuted);
          socketRef.current?.emit("media-status-change", {
            isVideoMuted: nextVideoMuted,
            isAudioMuted: isAudioMutedRef.current,
          });
        }
      }

      // Disable incoming video tracks from all remote peers to save bandwidth and CPU
      Object.values(peerConnectionsRef.current).forEach((pc) => {
        pc.getReceivers().forEach((receiver) => {
          if (receiver.track?.kind === "video") {
            receiver.track.enabled = !nextMode;
          }
        });
      });

      return nextMode;
    });
  };

  // Real-Time Polls Actions
  const createPoll = useCallback((question: string, options: string[]) => {
    if (socketRef.current) {
      socketRef.current.emit("poll-create", { question, options });
    }
  }, []);

  const votePoll = useCallback((pollId: string, optionId: string) => {
    if (socketRef.current) {
      socketRef.current.emit("poll-vote", { pollId, optionId });
    }
  }, []);

  // Real-Time Shared Notes Actions
  const updateSharedNotes = useCallback((notes: string) => {
    setSharedNotes(notes);
    if (socketRef.current) {
      socketRef.current.emit("notes-update", { notes });
    }
  }, []);

  // Host Waiting Room Actions
  const toggleWaitingRoom = useCallback(() => {
    if (socketRef.current) {
      socketRef.current.emit("toggle-waiting-room");
    }
  }, []);

  const hostAdmitGuest = useCallback((targetSocketId: string) => {
    if (socketRef.current) {
      socketRef.current.emit("host-admit-peer", { targetSocketId });
      setWaitingGuestsQueue((prev) => prev.filter((g) => g.socketId !== targetSocketId));
    }
  }, []);

  const hostDenyGuest = useCallback((targetSocketId: string) => {
    if (socketRef.current) {
      socketRef.current.emit("host-deny-peer", { targetSocketId });
      setWaitingGuestsQueue((prev) => prev.filter((g) => g.socketId !== targetSocketId));
    }
  }, []);

  return {
    socket: socketInstance,
    localStream,
    peers,
    presenceList,
    toggleAudio,
    toggleVideo,
    isAudioMuted,
    isVideoMuted,
    peerMediaStatus,
    videoDevices,
    audioDevices,
    selectedVideoDeviceId,
    selectedAudioDeviceId,
    switchCamera,
    switchMicrophone,
    roomNotFound,
    roomFull,
    messages,
    sendMessage,
    isScreenSharing,
    startScreenShare,
    stopScreenShare,
    speakingMap,
    networkQuality,
    isLowBandwidthMode,
    toggleLowBandwidthMode,
    // Pillar 2 (Option 2) Collaboration features
    isHost,
    isRoomLocked,
    roomLockedError,
    kickedFromRoom,
    hostNotification,
    raisedHands,
    isLocalHandRaised,
    toggleRaiseHand,
    reactions,
    sendReaction,
    screenSharingPeers,
    hostToggleLock,
    hostMutePeer,
    hostMuteAll,
    hostKickPeer,
    hostEndMeeting,
    // Real-Time Polls & Notes
    polls,
    createPoll,
    votePoll,
    sharedNotes,
    notesUpdatedBy,
    updateSharedNotes,
    // Waiting Room Controls
    isWaitingForAdmission,
    isWaitingRoomEnabled,
    waitingGuestsQueue,
    waitingRoomPendingMessage,
    toggleWaitingRoom,
    hostAdmitGuest,
    hostDenyGuest,
  };
};
