import React from 'react'
import { Audio } from '@remotion/media'
import { interpolate, staticFile, useCurrentFrame, useVideoConfig } from 'remotion'
import { VOICEOVER_START_FRAME } from '../types'

const FADE_FRAMES = 15 // 0.5s @ 30fps
const MUSIC_BASE_VOLUME = 0.16
const MUSIC_DUCKED_VOLUME = 0.09

export type AudioLayerProps = {
  voiceoverFile?: string
  voiceoverDurationSec?: number
  musicFile?: string
}

/**
 * Mixes the Kokoro voiceover WAV (full volume) with the CC0 music bed (~0.09–0.16)
 * using 0.5s fade-in/out and ducking while speech is playing.
 */
export const AudioLayer: React.FC<AudioLayerProps> = ({
  voiceoverFile,
  voiceoverDurationSec,
  musicFile,
}) => {
  const frame = useCurrentFrame()
  const { durationInFrames, fps } = useVideoConfig()

  const fadeIn = interpolate(frame, [0, FADE_FRAMES], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  })
  const fadeOut = interpolate(
    frame,
    [Math.max(0, durationInFrames - FADE_FRAMES), durationInFrames],
    [1, 0],
    {
      extrapolateLeft: 'clamp',
      extrapolateRight: 'clamp',
    },
  )

  let bedLevel = MUSIC_BASE_VOLUME
  if (voiceoverFile && voiceoverDurationSec && voiceoverDurationSec > 0) {
    const voiceEnd = Math.min(
      durationInFrames,
      VOICEOVER_START_FRAME + Math.ceil(voiceoverDurationSec * fps),
    )
    const duckIn = interpolate(
      frame,
      [Math.max(0, VOICEOVER_START_FRAME - 6), VOICEOVER_START_FRAME + 6],
      [MUSIC_BASE_VOLUME, MUSIC_DUCKED_VOLUME],
      { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' },
    )
    const duckOut = interpolate(
      frame,
      [Math.max(0, voiceEnd - 6), Math.min(durationInFrames, voiceEnd + 10)],
      [MUSIC_DUCKED_VOLUME, MUSIC_BASE_VOLUME],
      { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' },
    )
    bedLevel = frame < voiceEnd - 6 ? duckIn : duckOut
  }

  const musicVolume = bedLevel * fadeIn * fadeOut

  return (
    <>
      {musicFile ? <Audio src={staticFile(musicFile)} volume={musicVolume} loop /> : null}
      {voiceoverFile ? (
        <Audio src={staticFile(voiceoverFile)} from={VOICEOVER_START_FRAME} volume={1} />
      ) : null}
    </>
  )
}
