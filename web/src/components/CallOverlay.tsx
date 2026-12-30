// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import DefaultAvatar from '@/components/ui/DefaultAvatar'
import { useCallback, useEffect, useRef, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
  FiPhone,
  FiVideo,
  FiVideoOff,
  FiMic,
  FiMicOff,
  FiPhoneOff,
  FiMinimize2,
  FiMaximize2,
  FiRefreshCw,
  FiWifi,
  FiVolume2,
  FiVolumeX,
  FiMonitor,
  FiLock
} from 'react-icons/fi'
import { useCallStore, type RemoteMediaState } from '../store/callStore'
import {
  acceptCall,
  rejectCall,
  hangup,
  replaceVideoTrack,
  getNetworkQuality,
  setLocalAudioEnabled,
  setLocalVideoEnabled
} from '../lib/webrtc'
import { formatCallDuration } from '../lib/callUtils'
import { toAbsoluteUrl } from '../utils/url'
import toast from 'react-hot-toast'
import type { UserId } from '@nyx/shared'
import { useTranslation } from 'react-i18next'
import FullScreenDialog from './ui/FullScreenDialog'
import { createLogger } from '../lib/logger'

const logger = createLogger('components/CallOverlay')

type SinkableMedia = HTMLMediaElement & { setSinkId?: (sinkId: string) => Promise<void> }

const applySinkId = (element: HTMLMediaElement | null, sinkId: string | null) => {
  if (!element) return
  const sinkable = element as SinkableMedia
  if (typeof sinkable.setSinkId !== 'function') return
  void sinkable.setSinkId(sinkId ?? '').catch((err) => logger.warn('setSinkId failed', err))
}

const RemoteAudio = ({ stream, sinkId }: { stream?: MediaStream; sinkId: string | null }) => {
  const audioRef = useRef<HTMLAudioElement>(null)
  useEffect(() => {
    if (audioRef.current) audioRef.current.srcObject = stream ?? null
  }, [stream])
  useEffect(() => {
    applySinkId(audioRef.current, sinkId)
  }, [sinkId, stream])
  return <audio ref={audioRef} autoPlay playsInline hidden />
}

const RemoteStream = ({
  userId,
  stream,
  isVideo,
  profile,
  media,
  sinkId
}: {
  userId: UserId
  stream?: MediaStream
  isVideo: boolean
  profile: Record<string, unknown>
  media?: RemoteMediaState
  sinkId: string | null
}) => {
  const { t } = useTranslation(['chat', 'common'])
  const videoRef = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    if (videoRef.current && isVideo) {
      videoRef.current.srcObject = stream ?? null
    }
  }, [stream, isVideo])

  useEffect(() => {
    if (isVideo) applySinkId(videoRef.current, sinkId)
  }, [sinkId, isVideo, stream])

  const name = String(profile?.name ?? '') || t('common:defaults.user', 'User')
  const avatarUrl = String(profile?.avatarUrl ?? '') || undefined
  const audioMuted = media?.audio === false
  const videoOff = media?.video === false
  const showVideo = isVideo && stream && !videoOff

  const avatar = (
    <div className="relative">
      {avatarUrl ? (
        <img
          width="112"
          height="112"
          loading="eager"
          decoding="async"
          src={toAbsoluteUrl(avatarUrl)}
          alt={name}
          className="w-24 h-24 sm:w-28 sm:h-28 rounded-full object-cover border-2 border-white/20 shadow-2xl"
        />
      ) : (
        <DefaultAvatar
          name={name}
          id={userId}
          className="w-24 h-24 sm:w-28 sm:h-28 border-2 border-white/20 shadow-2xl text-3xl"
        />
      )}
      {audioMuted && (
        <div className="absolute -bottom-1 -right-1 w-8 h-8 rounded-full bg-black/70 border border-white/20 flex items-center justify-center">
          <FiMicOff size={14} className="text-red-400" />
        </div>
      )}
    </div>
  )

  if (!isVideo) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-3">
        <RemoteAudio stream={stream} sinkId={sinkId} />
        {avatar}
        <span className="text-sm font-semibold text-white/80">{name}</span>
        {!stream && (
          <span className="text-2xs uppercase tracking-widest text-white/40">
            {t('chat:calls.connecting')}
          </span>
        )}
      </div>
    )
  }

  return (
    <div className="relative w-full h-full min-h-0 bg-[#12151b] rounded-2xl overflow-hidden border border-white/10 flex items-center justify-center">
      <video
        ref={videoRef}
        autoPlay
        playsInline
        className={`w-full h-full object-cover ${showVideo ? 'opacity-100' : 'opacity-0'}`}
      />
      {!showVideo && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-gradient-to-b from-[#141821] to-[#0a0c10]">
          {stream ? avatar : <FiRefreshCw size={24} className="animate-spin text-white/50" />}
        </div>
      )}
      <div className="absolute bottom-3 left-3 flex items-center gap-2 px-2.5 py-1 bg-black/60 backdrop-blur-md rounded-lg text-2xs text-white/90 font-semibold max-w-[70%]">
        <span className="truncate">{name}</span>
        {audioMuted && <FiMicOff size={12} className="text-red-400 shrink-0" />}
      </div>
    </div>
  )
}

const CallButton = ({
  icon,
  label,
  onClick,
  variant = 'neutral',
  disabled
}: {
  icon: React.ReactNode
  label: string
  onClick: (e: React.MouseEvent) => void
  variant?: 'neutral' | 'active' | 'danger' | 'accent'
  disabled?: boolean
}) => {
  const variantClass =
    variant === 'danger'
      ? 'bg-red-500 hover:bg-red-600 text-white shadow-[0_0_24px_rgba(239,68,68,0.45)] border-red-400/30'
      : variant === 'active'
        ? 'bg-white text-black border-white'
        : variant === 'accent'
          ? 'bg-accent text-white border-accent/50'
          : 'bg-white/10 hover:bg-white/20 text-white border-white/10'
  return (
    <div className="flex flex-col items-center gap-1.5">
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label={label}
        title={label}
        className={`w-12 h-12 sm:w-14 sm:h-14 rounded-full flex items-center justify-center backdrop-blur-md border transition-all active:scale-95 disabled:opacity-40 ${variantClass}`}
      >
        {icon}
      </button>
      <span className="hidden sm:block text-[10px] font-semibold uppercase tracking-wide text-white/70 max-w-20 truncate">
        {label}
      </span>
    </div>
  )
}

export default function CallOverlay() {
  const { t } = useTranslation(['chat', 'common'])
  const {
    callState,
    remoteUsers,
    remoteStreams,
    remoteMedia,
    isVideoCall,
    isReceivingCall,
    isReconnecting,
    startedAt,
    localStream,
    isMinimized,
    toggleMinimize
  } = useCallStore()

  const localVideoRef = useRef<HTMLVideoElement>(null)
  const ringtoneRef = useRef<HTMLAudioElement | null>(null)

  const [isMuted, setIsMuted] = useState(false)
  const [isVideoOff, setIsVideoOff] = useState(false)
  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('user')
  const [networkQuality, setNetworkQuality] = useState<'Good' | 'Fair' | 'Poor'>('Good')
  const [isScreenSharing, setIsScreenSharing] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [audioOutputs, setAudioOutputs] = useState<MediaDeviceInfo[]>([])
  const [audioOutputId, setAudioOutputId] = useState<string | null>(null)
  const originalVideoTrackRef = useRef<MediaStreamTrack | null>(null)
  const screenTrackRef = useRef<MediaStreamTrack | null>(null)

  const isMobile = /Android|webOS|iPhone|iPad|iPod/i.test(navigator.userAgent)

  useEffect(() => {
    let wakeLock: WakeLockSentinel | null = null

    const requestWakeLock = async () => {
      if ('wakeLock' in navigator) {
        try {
          wakeLock = await navigator.wakeLock.request('screen')
        } catch (err) {
          logger.error('Failed to request Wake Lock', err)
        }
      }
    }

    const releaseWakeLock = async () => {
      if (wakeLock !== null) {
        try {
          await wakeLock.release()
          wakeLock = null
        } catch (err) {
          logger.error('Failed to release Wake Lock', err)
        }
      }
    }

    if (callState !== 'idle') {
      void requestWakeLock()
    } else {
      void releaseWakeLock()
    }

    const handleVisibilityChange = () => {
      if (wakeLock !== null && document.visibilityState === 'visible' && callState !== 'idle') {
        void requestWakeLock()
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      void releaseWakeLock()
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [callState])

  useEffect(() => {
    if (!ringtoneRef.current) {
      ringtoneRef.current = new Audio('/sounds/ringing.mp3')
      ringtoneRef.current.loop = true
    }
    const audio = ringtoneRef.current
    const isRinging = callState === 'calling' || callState === 'ringing'

    if (isRinging) {
      void audio.play().catch((e) => logger.warn('Audio play blocked by browser:', e))
    } else {
      audio.pause()
      audio.currentTime = 0
    }

    return () => {
      audio.pause()
      audio.currentTime = 0
    }
  }, [callState])

  useEffect(() => {
    if (callState !== 'ringing' || !isReceivingCall) return
    if (typeof navigator.vibrate !== 'function') return
    navigator.vibrate([0, 600, 400])
    const interval = setInterval(() => navigator.vibrate([0, 600, 400]), 2000)
    return () => {
      clearInterval(interval)
      navigator.vibrate(0)
    }
  }, [callState, isReceivingCall])

  useEffect(() => {
    if (localVideoRef.current && localStream && isVideoCall) {
      localVideoRef.current.srcObject = localStream
    }
  }, [localStream, callState, isVideoCall, isVideoOff])

  useEffect(() => {
    if (!startedAt) return
    setNow(Date.now())
    const interval = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(interval)
  }, [startedAt])

  useEffect(() => {
    if (callState !== 'connected') return
    const interval = setInterval(async () => {
      const quality = await getNetworkQuality()
      setNetworkQuality(quality)
    }, 2000)
    return () => clearInterval(interval)
  }, [callState])

  const refreshAudioOutputs = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return
    if (!('setSinkId' in HTMLMediaElement.prototype)) return
    try {
      const devices = await navigator.mediaDevices.enumerateDevices()
      setAudioOutputs(devices.filter((d) => d.kind === 'audiooutput'))
    } catch (err) {
      logger.warn('Failed to list audio outputs', err)
    }
  }, [])

  useEffect(() => {
    if (callState !== 'connected') return
    void refreshAudioOutputs()
    if (!navigator.mediaDevices?.addEventListener) return
    const onChange = () => void refreshAudioOutputs()
    navigator.mediaDevices.addEventListener('devicechange', onChange)
    return () => navigator.mediaDevices.removeEventListener('devicechange', onChange)
  }, [callState, refreshAudioOutputs])

  useEffect(() => {
    if (callState === 'idle') {
      setAudioOutputId(null)
      setIsScreenSharing(false)
      setIsMuted(false)
      setIsVideoOff(false)
    }
  }, [callState])

  const handleFlipCamera = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (isScreenSharing) return
    try {
      const newMode = facingMode === 'user' ? 'environment' : 'user'
      const newStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: newMode, width: { ideal: 1280 }, height: { ideal: 720 } }
      })
      const newVideoTrack = newStream.getVideoTracks()[0]
      if (!newVideoTrack) throw new Error('Camera track unavailable')
      newVideoTrack.enabled = !isVideoOff
      const oldTrack = localStream?.getVideoTracks()[0] ?? null
      await replaceVideoTrack(newVideoTrack)
      if (oldTrack && oldTrack !== newVideoTrack) oldTrack.stop()
      setFacingMode(newMode)
    } catch (err) {
      logger.error('Camera switch failed:', err)
      toast.error(t('chat:calls.camera_switch_failed'))
    }
  }

  const handleStopScreenShare = useCallback(async () => {
    const screenTrack = screenTrackRef.current
    screenTrackRef.current = null
    if (screenTrack) {
      screenTrack.onended = null
      screenTrack.stop()
    }
    const original = originalVideoTrackRef.current
    originalVideoTrackRef.current = null
    if (original && original.readyState === 'live') {
      original.enabled = !isVideoOff
      await replaceVideoTrack(original)
    } else {
      try {
        const cam = await navigator.mediaDevices.getUserMedia({
          video: { facingMode, width: { ideal: 1280 }, height: { ideal: 720 } }
        })
        const track = cam.getVideoTracks()[0]
        if (track) {
          track.enabled = !isVideoOff
          await replaceVideoTrack(track)
        }
      } catch (err) {
        logger.warn('Failed to restore camera after screen share', err)
      }
    }
    setIsScreenSharing(false)
    toast.success(t('chat:calls.screen_share_stopped'))
  }, [facingMode, isVideoOff, t])

  const handleToggleScreenShare = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (isScreenSharing) {
      await handleStopScreenShare()
      return
    }
    try {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: false
      })
      const screenTrack = displayStream.getVideoTracks()[0]
      if (!screenTrack) throw new Error('Screen track unavailable')
      screenTrackRef.current = screenTrack
      const cameraTrack = localStream?.getVideoTracks()[0] ?? null
      originalVideoTrackRef.current = cameraTrack
      await replaceVideoTrack(screenTrack)
      setIsScreenSharing(true)
      toast.success(t('chat:calls.screen_share_started'))
      screenTrack.onended = () => {
        void handleStopScreenShare()
      }
    } catch (err) {
      if ((err as Error)?.name === 'NotAllowedError') return
      logger.error('Screen share error:', err)
      toast.error(t('chat:calls.screen_share_failed'))
    }
  }

  const toggleMute = (e: React.MouseEvent) => {
    e.stopPropagation()
    const next = !isMuted
    setIsMuted(next)
    setLocalAudioEnabled(!next)
  }

  const toggleVideo = (e: React.MouseEvent) => {
    e.stopPropagation()
    const next = !isVideoOff
    setIsVideoOff(next)
    setLocalVideoEnabled(!next)
  }

  const handleToggleSpeaker = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!('setSinkId' in HTMLMediaElement.prototype) || audioOutputs.length === 0) {
      toast(t('chat:calls.speaker_unavailable'))
      return
    }
    const currentIndex = audioOutputs.findIndex(
      (device) => device.deviceId === (audioOutputId ?? '')
    )
    const nextIndex = currentIndex + 1 >= audioOutputs.length ? 0 : currentIndex + 1
    const nextDevice = audioOutputs[nextIndex]
    if (!nextDevice) return
    setAudioOutputId(nextDevice.deviceId === 'default' ? null : nextDevice.deviceId)
  }

  if (callState === 'idle') return null

  const mainRemoteUser = remoteUsers[0] || {
    id: 'unknown',
    name: t('common:defaults.someone', 'Someone')
  }
  const profileName =
    remoteUsers.length > 1
      ? `${t('chat:calls.group_call', 'Group call')} (${remoteUsers.length})`
      : mainRemoteUser.name || t('common:defaults.someone', 'Someone')
  const profileAvatar = toAbsoluteUrl((mainRemoteUser as { avatarUrl?: string | null }).avatarUrl)

  const durationSeconds = startedAt ? Math.max(0, Math.floor((now - startedAt) / 1000)) : 0
  const durationText = startedAt ? formatCallDuration(durationSeconds) : ''
  const statusText =
    callState === 'calling'
      ? t('chat:calls.ringing')
      : isReconnecting
        ? t('chat:calls.reconnecting')
        : callState === 'connected' && !startedAt
          ? t('chat:calls.connecting')
          : durationText

  const showControls = callState === 'calling' || callState === 'connected'
  const isConnected = callState === 'connected'

  return (
    <AnimatePresence>
      {callState === 'ringing' && isReceivingCall && (
        <FullScreenDialog label={profileName} className="fixed inset-0 z-[9999] overflow-visible">
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/70 backdrop-blur-xl"
          >
            {profileAvatar && (
              <img
                src={profileAvatar}
                alt=""
                aria-hidden="true"
                className="absolute inset-0 w-full h-full object-cover blur-3xl scale-110 opacity-30 pointer-events-none"
              />
            )}
            <motion.div
              initial={{ scale: 0.92, y: 16 }}
              animate={{ scale: 1, y: 0 }}
              className="relative px-8 py-10 flex flex-col items-center text-white max-w-sm w-full"
            >
              <div className="relative mb-6">
                <div className="absolute -inset-4 rounded-full border border-white/20 animate-ping opacity-40" />
                <div className="relative w-28 h-28 rounded-full overflow-hidden border-2 border-white/25 shadow-2xl">
                  {profileAvatar ? (
                    <img
                      width="112"
                      height="112"
                      loading="eager"
                      decoding="async"
                      src={profileAvatar}
                      alt={profileName}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <DefaultAvatar
                      name={profileName}
                      id={mainRemoteUser.id}
                      className="w-full h-full text-4xl"
                    />
                  )}
                </div>
              </div>

              <h3 className="text-2xl font-bold tracking-tight text-center break-words max-w-full">
                {profileName}
              </h3>
              <p className="text-white/60 mt-1.5 text-xs uppercase tracking-widest">
                {isVideoCall ? t('chat:calls.incoming_video') : t('chat:calls.incoming_voice')}
              </p>

              <div className="flex items-center gap-10 mt-10">
                <div className="flex flex-col items-center gap-2">
                  <button
                    type="button"
                    onClick={rejectCall}
                    aria-label={t('chat:calls.actions.reject')}
                    title={t('chat:calls.actions.reject')}
                    className="w-16 h-16 rounded-full bg-red-500 hover:bg-red-600 text-white flex items-center justify-center shadow-[0_0_28px_rgba(239,68,68,0.5)] border border-red-400/30 active:scale-95 transition-all"
                  >
                    <FiPhoneOff size={26} />
                  </button>
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-white/70">
                    {t('chat:calls.actions.reject')}
                  </span>
                </div>
                <div className="flex flex-col items-center gap-2">
                  <button
                    type="button"
                    onClick={acceptCall}
                    aria-label={
                      isVideoCall
                        ? t('chat:calls.actions.accept_video')
                        : t('chat:calls.actions.accept_voice')
                    }
                    title={
                      isVideoCall
                        ? t('chat:calls.actions.accept_video')
                        : t('chat:calls.actions.accept_voice')
                    }
                    className="w-16 h-16 rounded-full bg-green-500 hover:bg-green-600 text-white flex items-center justify-center shadow-[0_0_28px_rgba(34,197,94,0.5)] border border-green-400/30 active:scale-95 transition-all animate-pulse"
                  >
                    {isVideoCall ? <FiVideo size={26} /> : <FiPhone size={26} />}
                  </button>
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-white/70">
                    {isVideoCall
                      ? t('chat:calls.actions.accept_video')
                      : t('chat:calls.actions.accept_voice')}
                  </span>
                </div>
              </div>
            </motion.div>
          </motion.div>
        </FullScreenDialog>
      )}

      {showControls && (
        <FullScreenDialog
          modal={!isMinimized}
          label={profileName}
          className={
            isMinimized
              ? 'fixed bottom-20 right-4 h-44 w-32 sm:h-64 sm:w-44 overflow-hidden bg-transparent z-[9999] rounded-2xl'
              : 'fixed inset-0 overflow-hidden bg-transparent z-[9999]'
          }
        >
          {isMinimized ? (
            <motion.div
              drag
              dragMomentum={false}
              onDragStart={() => setIsDragging(true)}
              onDragEnd={() => setTimeout(() => setIsDragging(false), 150)}
              onClick={(e) => {
                if (isDragging) {
                  e.stopPropagation()
                  return
                }
                toggleMinimize()
              }}
              style={{ touchAction: 'none' }}
              className="relative w-full h-full bg-[#07090c] rounded-2xl overflow-hidden cursor-grab active:cursor-grabbing shadow-2xl border border-white/15 flex items-center justify-center"
            >
              {isVideoCall &&
              !isScreenSharing &&
              remoteUsers[0] &&
              remoteStreams[remoteUsers[0].id] ? (
                <video
                  ref={(el) => {
                    if (el) el.srcObject = remoteStreams[remoteUsers[0]!.id] ?? null
                  }}
                  autoPlay
                  playsInline
                  className="w-full h-full object-cover"
                />
              ) : (
                <div className="flex flex-col items-center gap-1 px-2 text-center">
                  {profileAvatar ? (
                    <img
                      src={profileAvatar}
                      alt={profileName}
                      className="w-12 h-12 rounded-full object-cover"
                    />
                  ) : (
                    <DefaultAvatar
                      name={profileName}
                      id={mainRemoteUser.id}
                      className="w-12 h-12 text-lg"
                    />
                  )}
                  <span className="text-[10px] font-semibold text-white/80 truncate max-w-full">
                    {profileName}
                  </span>
                  {durationText && (
                    <span className="text-[10px] text-white/50 font-mono">{durationText}</span>
                  )}
                </div>
              )}
              {!isVideoCall &&
                remoteUsers.map((user) => (
                  <RemoteAudio
                    key={user.id}
                    stream={remoteStreams[user.id]}
                    sinkId={audioOutputId}
                  />
                ))}
              <div className="absolute inset-0 flex items-center justify-center bg-black/30 opacity-0 hover:opacity-100 focus-within:opacity-100 transition-opacity">
                <FiMaximize2 size={26} className="text-white drop-shadow-md" />
              </div>
            </motion.div>
          ) : (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="relative w-full h-full bg-[#07090c] text-white flex flex-col overflow-hidden"
            >
              {!isVideoCall && profileAvatar && (
                <img
                  src={profileAvatar}
                  alt=""
                  aria-hidden="true"
                  className="absolute inset-0 w-full h-full object-cover blur-3xl scale-110 opacity-30 pointer-events-none"
                />
              )}

              <div className="relative flex items-center justify-between px-4 pt-[calc(1rem+env(safe-area-inset-top,0px))] pb-2 z-30">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    toggleMinimize()
                  }}
                  aria-label={t('chat:calls.actions.minimize')}
                  title={t('chat:calls.actions.minimize')}
                  className="w-10 h-10 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md flex items-center justify-center transition-all"
                >
                  <FiMinimize2 size={18} />
                </button>

                <div className="flex flex-col items-center min-w-0 px-3">
                  <span className="text-sm sm:text-base font-bold truncate max-w-[55vw] sm:max-w-xs">
                    {profileName}
                  </span>
                  <span className="text-[11px] font-mono text-white/60 flex items-center gap-1.5">
                    {statusText}
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  <span
                    className="hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/5 border border-white/10 text-[10px] uppercase tracking-wider text-white/60"
                    title={t('chat:calls.encrypted')}
                  >
                    <FiLock size={11} />
                    {t('chat:calls.encrypted_short')}
                  </span>
                  {isConnected && (
                    <span
                      className={`flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider backdrop-blur-md ${
                        networkQuality === 'Poor'
                          ? 'bg-red-500/80'
                          : networkQuality === 'Fair'
                            ? 'bg-yellow-500/80'
                            : 'bg-green-500/80'
                      }`}
                    >
                      <FiWifi size={11} /> {networkQuality}
                    </span>
                  )}
                </div>
              </div>

              <div className="relative flex-1 min-h-0 flex items-center justify-center p-2 sm:p-4">
                {callState === 'calling' && (
                  <div className="flex flex-col items-center gap-4 z-10">
                    <div className="relative">
                      <div className="absolute -inset-3 rounded-full border border-white/15 animate-pulse" />
                      <div className="w-28 h-28 sm:w-32 sm:h-32 rounded-full overflow-hidden border-2 border-white/20 shadow-2xl">
                        {profileAvatar ? (
                          <img
                            width="128"
                            height="128"
                            loading="eager"
                            decoding="async"
                            src={profileAvatar}
                            alt={profileName}
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <DefaultAvatar
                            name={profileName}
                            id={mainRemoteUser.id}
                            className="w-full h-full text-4xl"
                          />
                        )}
                      </div>
                    </div>
                    <h2 className="text-2xl font-bold tracking-tight text-center break-words max-w-xs">
                      {profileName}
                    </h2>
                    <p className="text-white/60 text-xs uppercase tracking-widest flex items-center gap-2">
                      <span className="flex gap-1">
                        <span className="w-1.5 h-1.5 rounded-full bg-white/60 animate-bounce" />
                        <span className="w-1.5 h-1.5 rounded-full bg-white/60 animate-bounce [animation-delay:0.15s]" />
                        <span className="w-1.5 h-1.5 rounded-full bg-white/60 animate-bounce [animation-delay:0.3s]" />
                      </span>
                      {t('chat:calls.ringing')}
                    </p>
                  </div>
                )}

                {isConnected && (
                  <div
                    className={`grid gap-2 sm:gap-3 w-full h-full max-w-6xl mx-auto ${
                      remoteUsers.length <= 1
                        ? 'grid-cols-1'
                        : remoteUsers.length <= 2
                          ? 'grid-cols-1 md:grid-cols-2'
                          : remoteUsers.length <= 4
                            ? 'grid-cols-2'
                            : 'grid-cols-2 md:grid-cols-3'
                    }`}
                  >
                    {remoteUsers.map((user) => (
                      <RemoteStream
                        key={user.id}
                        userId={user.id}
                        stream={remoteStreams[user.id]}
                        isVideo={isVideoCall}
                        profile={user}
                        media={remoteMedia[user.id]}
                        sinkId={audioOutputId}
                      />
                    ))}
                  </div>
                )}

                {isVideoCall && isConnected && (
                  <div className="absolute bottom-4 right-4 w-24 h-32 sm:w-36 sm:h-48 rounded-2xl overflow-hidden shadow-2xl border border-white/15 bg-black z-30">
                    <video
                      ref={localVideoRef}
                      autoPlay
                      playsInline
                      muted
                      className={`w-full h-full object-cover ${isVideoOff || isScreenSharing ? 'opacity-0' : 'opacity-100'}`}
                    />
                    {(isVideoOff || isScreenSharing) && (
                      <div className="absolute inset-0 flex items-center justify-center bg-[#12151b] text-white/70 text-[10px] uppercase tracking-wider text-center px-2">
                        {isScreenSharing
                          ? t('chat:calls.screen_sharing_label')
                          : t('chat:calls.camera_off')}
                      </div>
                    )}
                    <div className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 bg-black/60 backdrop-blur-md rounded text-[9px] text-white/90 font-semibold uppercase">
                      {t('chat:calls.you')}
                    </div>
                  </div>
                )}
              </div>

              <div className="relative z-40 flex justify-center items-end gap-3 sm:gap-5 px-3 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] pt-3">
                {isVideoCall && isConnected && !isScreenSharing && (
                  <CallButton
                    icon={<FiRefreshCw size={20} />}
                    label={t('chat:calls.actions.flip_camera')}
                    onClick={(e) => void handleFlipCamera(e)}
                  />
                )}

                {isVideoCall && isConnected && !isMobile && (
                  <CallButton
                    icon={<FiMonitor size={20} />}
                    label={
                      isScreenSharing
                        ? t('chat:calls.actions.stop_sharing')
                        : t('chat:calls.actions.share_screen')
                    }
                    variant={isScreenSharing ? 'accent' : 'neutral'}
                    onClick={(e) => void handleToggleScreenShare(e)}
                  />
                )}

                <CallButton
                  icon={isMuted ? <FiMicOff size={22} /> : <FiMic size={22} />}
                  label={isMuted ? t('chat:calls.actions.unmute') : t('chat:calls.actions.mute')}
                  variant={isMuted ? 'active' : 'neutral'}
                  onClick={toggleMute}
                />

                {isVideoCall && (
                  <CallButton
                    icon={isVideoOff ? <FiVideoOff size={22} /> : <FiVideo size={22} />}
                    label={
                      isVideoOff
                        ? t('chat:calls.actions.video_on')
                        : t('chat:calls.actions.video_off')
                    }
                    variant={isVideoOff ? 'active' : 'neutral'}
                    onClick={toggleVideo}
                  />
                )}

                {isConnected && (
                  <CallButton
                    icon={audioOutputId ? <FiVolumeX size={20} /> : <FiVolume2 size={20} />}
                    label={
                      audioOutputId
                        ? t('chat:calls.actions.earpiece')
                        : t('chat:calls.actions.speaker')
                    }
                    variant={audioOutputId ? 'accent' : 'neutral'}
                    onClick={handleToggleSpeaker}
                  />
                )}

                <CallButton
                  icon={<FiPhoneOff size={22} />}
                  label={t('chat:calls.actions.end')}
                  variant="danger"
                  onClick={(e) => {
                    e.stopPropagation()
                    hangup()
                  }}
                />
              </div>
            </motion.div>
          )}
        </FullScreenDialog>
      )}
    </AnimatePresence>
  )
}
