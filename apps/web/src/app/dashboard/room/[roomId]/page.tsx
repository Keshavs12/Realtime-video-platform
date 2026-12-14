"use client";

import React, { use, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/context/AuthContext";
import { useRoom } from "@/hooks/useRoom";
import { useMeetingRecorder } from "@/hooks/useMeetingRecorder";
import { useSpeechCaptions } from "@/hooks/useSpeechCaptions";
import { formatDuration } from "@/lib/videoStorage";
import { GreenRoomLobby } from "@/components/GreenRoomLobby";
import { WhiteboardModal } from "@/components/WhiteboardModal";
import {
  playJoinChime,
  playLeaveChime,
  playMuteChime,
  playUnmuteChime,
  playPopChime,
} from "@/utils/audioChimes";
import styles from "@/styles/room.module.scss";

import {
  RoomNotFoundScreen,
  RoomFullScreen,
  RoomLockedScreen,
  KickedFromRoomScreen,
  WaitingForHostScreen,
} from "./components/RoomStatusScreens";
import { RoomHeader } from "./components/RoomHeader";
import { RoomVideoStage } from "./components/RoomVideoStage";
import { RoomControlBar } from "./components/RoomControlBar";
import { RoomSidebar, SidebarTabType } from "./components/RoomSidebar";
import { RecordingCompletionModal } from "./components/RecordingCompletionModal";
import { MeetingRecapModal } from "./components/MeetingRecapModal";

export default function RoomPage({ params }: Readonly<{ params: Promise<{ roomId: string }> }>) {
  const { roomId } = use(params);
  const router = useRouter();
  const { user } = useAuth();
  const [guestName, setGuestName] = useState("");
  // Pre-Join "Green Room" Lobby state (declared before useRoom to avoid premature join BUG-005)
  const [hasJoinedLobby, setHasJoinedLobby] = useState(false);
  const isGuest = !user;
  const localDisplayName = user?.name || guestName?.trim() || "You";

  const {
    socket,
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
    // Collaboration features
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
  } = useRoom(roomId, user, guestName, hasJoinedLobby);

  const [chatInput, setChatInput] = useState("");
  const [unreadCount, setUnreadCount] = useState(0);
  const [spotlightId, setSpotlightId] = useState<string | null>(null);
  const [showReactionsPicker, setShowReactionsPicker] = useState(false);
  const isChatAtBottomRef = useRef(true);
  const chatMessagesRef = useRef<HTMLDivElement | null>(null);

  // In-Call Meeting Recording & Studio hook
  const [showRecordModal, setShowRecordModal] = useState(false);
  const [recordVideoUrl, setRecordVideoUrl] = useState<string | null>(null);

  // Real-Time Collaborative Whiteboard state
  const [showWhiteboard, setShowWhiteboard] = useState(false);

  // Active call duration timer
  const [callDurationSeconds, setCallDurationSeconds] = useState(0);
  useEffect(() => {
    if (!hasJoinedLobby) return;
    const interval = setInterval(() => {
      setCallDurationSeconds((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(interval);
  }, [hasJoinedLobby]);

  // AI Closed Captions Hook
  const { isCaptionsEnabled, toggleCaptions, currentCaption, transcriptHistory } = useSpeechCaptions(
    localDisplayName,
    isAudioMuted
  );
  const [showRecapModal, setShowRecapModal] = useState(false);
  const [isBackgroundBlur, setIsBackgroundBlur] = useState(false);

  // Collapsible sidebar & tabs (closed by default on mobile so video is front and center)
  const [isSidebarOpen, setIsSidebarOpen] = useState(() => {
    if (typeof window !== "undefined") {
      // A phone in landscape is wider than 768px but only ~400px tall: the panel would cover
      // half of the video there, so treat short screens like phones too.
      return window.innerWidth > 768 && window.innerHeight > 500;
    }
    return true;
  });
  const [sidebarTab, setSidebarTab] = useState<SidebarTabType>("chat");
  const [copiedLink, setCopiedLink] = useState(false);

  const handleCopyMeetingLink = () => {
    if (typeof navigator !== "undefined") {
      void navigator.clipboard.writeText(window.location.href);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
    }
  };

  const handleToggleSidebarTab = (tab: SidebarTabType) => {
    if (isSidebarOpen && sidebarTab === tab) {
      setIsSidebarOpen(false);
    } else {
      setIsSidebarOpen(true);
      setSidebarTab(tab);
      if (tab === "chat") {
        setUnreadCount(0);
      }
    }
  };

  const {
    isRecording,
    isPaused,
    recordingSeconds,
    lastSavedRecording,
    startRecording,
    stopRecording,
    pauseRecording,
    resumeRecording,
    downloadRecording,
  } = useMeetingRecorder({
    roomCode: roomId,
    localStream,
    ownerId: user?.id,
    onRecordingComplete: () => {
      setShowRecordModal(true);
    },
  });

  useEffect(() => {
    let isMounted = true;
    if (lastSavedRecording?.blob) {
      const url = URL.createObjectURL(lastSavedRecording.blob);
      void Promise.resolve().then(() => {
        if (isMounted) {
          setRecordVideoUrl(url);
        }
      });
      return () => {
        isMounted = false;
        URL.revokeObjectURL(url);
      };
    } else {
      void Promise.resolve().then(() => {
        if (isMounted) {
          setRecordVideoUrl(null);
        }
      });
    }
    return () => {
      isMounted = false;
    };
  }, [lastSavedRecording]);

  const handleLeave = () => {
    if (isHost && presenceList.length > 0) {
      if (typeof window !== "undefined") {
        const confirmEnd = window.confirm(
          "Do you want to END the meeting for all participants?\n\n• OK = End Meeting for All\n• Cancel = Leave without ending"
        );
        if (confirmEnd) {
          hostEndMeeting();
        }
      }
    }
    if (isGuest) {
      router.push("/login");
    } else {
      router.push("/dashboard");
    }
  };

  // Audio chime feedback for peer arrival/departure
  const prevPresenceCountRef = useRef<number | null>(null);
  useEffect(() => {
    if (!hasJoinedLobby) return;
    const currentCount = presenceList.length;
    if (prevPresenceCountRef.current !== null) {
      if (currentCount > prevPresenceCountRef.current) {
        playJoinChime();
      } else if (currentCount < prevPresenceCountRef.current) {
        playLeaveChime();
      }
    }
    prevPresenceCountRef.current = currentCount;
  }, [presenceList.length, hasJoinedLobby]);

  // Audio chime for incoming reactions
  const prevReactionCountRef = useRef(0);
  useEffect(() => {
    if (reactions.length > prevReactionCountRef.current) {
      playPopChime();
    }
    prevReactionCountRef.current = reactions.length;
  }, [reactions.length]);

  const handleToggleAudio = () => {
    if (isAudioMuted) {
      playUnmuteChime();
    } else {
      playMuteChime();
    }
    toggleAudio();
  };

  const handleSendMessage = (e: React.SyntheticEvent) => {
    e.preventDefault();
    if (!chatInput.trim()) return;
    sendMessage(chatInput.trim());
    setChatInput("");
  };

  const handleToggleScreenShare = () => {
    if (isScreenSharing) {
      stopScreenShare();
    } else {
      startScreenShare().catch((err) => console.error("Failed to start screen share:", err));
    }
  };

  const isSpotlightValid = spotlightId === "local" || peers.some((p) => p.socketId === spotlightId);
  const activeSpotlightId = isSpotlightValid ? spotlightId : null;

  // Auto-spotlight the active screen presenter so the shared screen takes center stage
  useEffect(() => {
    if (isScreenSharing) {
      setSpotlightId("local");
    } else if (screenSharingPeers.size > 0) {
      const presenterSocketId = Array.from(screenSharingPeers)[0];
      setSpotlightId(presenterSocketId);
    } else if (spotlightId === "local" && !isScreenSharing) {
      setSpotlightId(null);
    }
  }, [isScreenSharing, screenSharingPeers]);

  const handleChatScroll = () => {
    if (!chatMessagesRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = chatMessagesRef.current;
    const atBottom = scrollHeight - scrollTop - clientHeight < 60;
    isChatAtBottomRef.current = atBottom;
    if (atBottom) {
      setUnreadCount(0);
    }
  };

  useEffect(() => {
    if (messages.length === 0) return;
    const lastMsg = messages.at(-1);

    // Only count as "read" when the chat panel is actually visible and scrolled to the bottom.
    const isChatVisible = isSidebarOpen && sidebarTab === "chat";
    if ((isChatVisible && isChatAtBottomRef.current) || lastMsg?.isLocal) {
      requestAnimationFrame(() => {
        chatMessagesRef.current?.scrollTo({ top: chatMessagesRef.current.scrollHeight, behavior: "smooth" });
      });
      setUnreadCount(0);
    } else {
      setUnreadCount((prev) => prev + 1);
    }
    // Runs per new message only. Adding isSidebarOpen/sidebarTab would re-run it on every
    // sidebar toggle and wrongly bump the unread count; it reads their current values anyway.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages]);

  useEffect(() => {
    if (!roomNotFound) return;
    const timer = setTimeout(() => {
      router.replace(isGuest ? "/" : "/dashboard");
    }, 3500);
    return () => clearTimeout(timer);
  }, [roomNotFound, router, isGuest]);

  useEffect(() => {
    if (!roomFull) return;
    const timer = setTimeout(() => {
      router.replace(isGuest ? "/" : "/dashboard");
    }, 3000);
    return () => clearTimeout(timer);
  }, [roomFull, router, isGuest]);

  useEffect(() => {
    if (!showRecordModal) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowRecordModal(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [showRecordModal]);

  if (roomNotFound) {
    return <RoomNotFoundScreen onReturn={() => router.replace(isGuest ? "/" : "/dashboard")} />;
  }

  if (roomFull) {
    return <RoomFullScreen onReturn={() => router.replace(isGuest ? "/" : "/dashboard")} />;
  }

  if (roomLockedError) {
    return <RoomLockedScreen onReturn={() => router.replace(isGuest ? "/" : "/dashboard")} />;
  }

  if (kickedFromRoom) {
    return <KickedFromRoomScreen onReturn={() => router.replace(isGuest ? "/" : "/dashboard")} />;
  }

  if (isWaitingForAdmission) {
    return (
      <WaitingForHostScreen
        message={waitingRoomPendingMessage}
        onCancel={handleLeave}
      />
    );
  }

  if (!hasJoinedLobby) {
    return (
      <GreenRoomLobby
        roomId={roomId}
        userName={localDisplayName}
        isGuest={isGuest}
        guestName={guestName}
        onGuestNameChange={setGuestName}
        localStream={localStream}
        isAudioMuted={isAudioMuted}
        isVideoMuted={isVideoMuted}
        toggleAudio={toggleAudio}
        toggleVideo={toggleVideo}
        videoDevices={videoDevices}
        audioDevices={audioDevices}
        selectedVideoDeviceId={selectedVideoDeviceId}
        selectedAudioDeviceId={selectedAudioDeviceId}
        switchCamera={switchCamera}
        switchMicrophone={switchMicrophone}
        participantCount={presenceList.length}
        onJoinMeeting={(joinedName?: string) => {
          setHasJoinedLobby(true);
          const finalName = joinedName?.trim() || guestName?.trim() || user?.name || "Guest";
          if (socket) {
            socket.emit("update-name", { name: finalName });
          }
        }}
        onCancel={() => (isGuest ? router.push("/login") : router.push("/dashboard"))}
      />
    );
  }

  return (
    <div className={styles.roomContainer}>
      <RoomHeader
        roomId={roomId}
        copiedLink={copiedLink}
        onCopyMeetingLink={handleCopyMeetingLink}
        callDurationSeconds={callDurationSeconds}
        formatDuration={formatDuration}
        isRecording={isRecording}
        isPaused={isPaused}
        recordingSeconds={recordingSeconds}
        onResumeRecording={resumeRecording}
        onPauseRecording={pauseRecording}
        onStopRecording={stopRecording}
        isSidebarOpen={isSidebarOpen}
        sidebarTab={sidebarTab}
        onToggleSidebarTab={handleToggleSidebarTab}
        participantCount={presenceList.length + 1}
        unreadCount={unreadCount}
        isHost={isHost}
        onOpenRecap={() => setShowRecapModal(true)}
      />

      <RoomVideoStage
        localStream={localStream}
        localDisplayName={localDisplayName}
        isHost={isHost}
        isLocalHandRaised={isLocalHandRaised}
        isScreenSharing={isScreenSharing}
        isVideoMuted={isVideoMuted}
        isAudioMuted={isAudioMuted}
        peerMediaStatus={peerMediaStatus}
        speakingMap={speakingMap}
        peers={peers}
        presenceList={presenceList}
        networkQuality={networkQuality}
        raisedHands={raisedHands}
        screenSharingPeers={screenSharingPeers}
        activeSpotlightId={activeSpotlightId}
        onSetSpotlightId={setSpotlightId}
        hostNotification={hostNotification}
        isLowBandwidthMode={isLowBandwidthMode}
        reactions={reactions}
        onCopyMeetingLink={handleCopyMeetingLink}
        copiedLink={copiedLink}
        currentCaption={currentCaption}
        isCaptionsEnabled={isCaptionsEnabled}
        isBackgroundBlur={isBackgroundBlur}
      />

      <RoomControlBar
        isAudioMuted={isAudioMuted}
        isVideoMuted={isVideoMuted}
        isScreenSharing={isScreenSharing}
        isRecording={isRecording}
        showWhiteboard={showWhiteboard}
        isLocalHandRaised={isLocalHandRaised}
        showReactionsPicker={showReactionsPicker}
        isLowBandwidthMode={isLowBandwidthMode}
        isCaptionsEnabled={isCaptionsEnabled}
        onToggleCaptions={toggleCaptions}
        isBackgroundBlur={isBackgroundBlur}
        onToggleBackgroundBlur={() => setIsBackgroundBlur((prev) => !prev)}
        isSidebarOpen={isSidebarOpen}
        videoDevices={videoDevices}
        audioDevices={audioDevices}
        selectedVideoDeviceId={selectedVideoDeviceId}
        selectedAudioDeviceId={selectedAudioDeviceId}
        onToggleAudio={handleToggleAudio}
        onToggleVideo={toggleVideo}
        onToggleScreenShare={handleToggleScreenShare}
        onToggleRecording={isRecording ? stopRecording : startRecording}
        onToggleWhiteboard={() => setShowWhiteboard((prev) => !prev)}
        onToggleRaiseHand={toggleRaiseHand}
        onToggleReactionsPicker={() => setShowReactionsPicker((prev) => !prev)}
        onSendReaction={(emoji) => {
          // The sound plays once from the reactions effect when the reaction appears.
          sendReaction(emoji);
          setShowReactionsPicker(false);
        }}
        onToggleLowBandwidthMode={toggleLowBandwidthMode}
        onToggleSidebar={() => {
          if (!isSidebarOpen) {
            setSidebarTab("chat");
          }
          setIsSidebarOpen((prev) => !prev);
          setUnreadCount(0);
        }}
        onLeave={handleLeave}
        onSwitchCamera={switchCamera}
        onSwitchMicrophone={switchMicrophone}
      />

      {isSidebarOpen && (
        <RoomSidebar
          sidebarTab={sidebarTab}
          onSelectTab={(tab) => {
            setSidebarTab(tab);
            if (tab === "chat") setUnreadCount(0);
          }}
          onClose={() => setIsSidebarOpen(false)}
          localDisplayName={localDisplayName}
          isHost={isHost}
          isLocalHandRaised={isLocalHandRaised}
          presenceList={presenceList}
          peers={peers}
          raisedHands={raisedHands}
          onHostMutePeer={hostMutePeer}
          onHostKickPeer={hostKickPeer}
          isRoomLocked={isRoomLocked}
          onHostToggleLock={hostToggleLock}
          onHostMuteAll={hostMuteAll}
          messages={messages}
          chatMessagesRef={chatMessagesRef}
          onChatScroll={handleChatScroll}
          chatInput={chatInput}
          onChatInputChange={setChatInput}
          onSendMessage={handleSendMessage}
          unreadCount={unreadCount}
          roomId={roomId}
          polls={polls}
          onCreatePoll={createPoll}
          onVotePoll={votePoll}
          sharedNotes={sharedNotes}
          notesUpdatedBy={notesUpdatedBy}
          onUpdateSharedNotes={updateSharedNotes}
          isWaitingRoomEnabled={isWaitingRoomEnabled}
          waitingGuestsQueue={waitingGuestsQueue}
          onToggleWaitingRoom={toggleWaitingRoom}
          onHostAdmitGuest={hostAdmitGuest}
          onHostDenyGuest={hostDenyGuest}
        />
      )}

      <RecordingCompletionModal
        isOpen={showRecordModal}
        recording={lastSavedRecording}
        videoUrl={recordVideoUrl}
        onClose={() => setShowRecordModal(false)}
        onDownload={downloadRecording}
        onViewStudio={() => {
          setShowRecordModal(false);
          router.push("/dashboard/videos");
        }}
        formatDuration={formatDuration}
      />

      <WhiteboardModal
        isOpen={showWhiteboard}
        onClose={() => setShowWhiteboard(false)}
        socket={socket}
        roomId={roomId}
      />

      <MeetingRecapModal
        isOpen={showRecapModal}
        onClose={() => setShowRecapModal(false)}
        roomId={roomId}
        durationSeconds={callDurationSeconds}
        formatDuration={formatDuration}
        presenceList={presenceList}
        peers={peers}
        messages={messages}
        transcriptHistory={transcriptHistory}
      />
    </div>
  );
}
