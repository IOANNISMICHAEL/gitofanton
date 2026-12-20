import React from 'react'
import { type CalculateMetadataFunction, Composition } from 'remotion'
import { CountdownVideo } from './compositions/CountdownVideo'
import { SpotlightVideo } from './compositions/SpotlightVideo'
import {
  COMPOSITION_ID,
  COUNTDOWN_FRAMES,
  MAX_DURATION_FRAMES,
  MIN_DURATION_FRAMES,
  SAMPLE_DRAFT,
  SPOTLIGHT_FRAMES,
  VIDEO_FPS,
  VIDEO_HEIGHT,
  VIDEO_WIDTH,
  VOICEOVER_START_FRAME,
  type PostFormat,
  type VideoProps,
} from './types'

const TAIL_PADDING_SECONDS = 1.5

const defaultFor = (format: PostFormat, title: string): VideoProps => ({
  draft: { ...SAMPLE_DRAFT, format, title },
})

const makeCalculateMetadata =
  (defaultFrames: number): CalculateMetadataFunction<VideoProps> =>
  ({ props }) => {
    const voiceSec = props.voiceoverDurationSec
    if (typeof voiceSec !== 'number' || !Number.isFinite(voiceSec) || voiceSec <= 0) {
      return { durationInFrames: defaultFrames }
    }
    const desiredFrames =
      VOICEOVER_START_FRAME + Math.ceil((voiceSec + TAIL_PADDING_SECONDS) * VIDEO_FPS)
    const clamped = Math.min(
      MAX_DURATION_FRAMES,
      Math.max(MIN_DURATION_FRAMES, defaultFrames, desiredFrames),
    )
    return { durationInFrames: clamped }
  }

const calculateCountdownMetadata = makeCalculateMetadata(COUNTDOWN_FRAMES)
const calculateSpotlightMetadata = makeCalculateMetadata(SPOTLIGHT_FRAMES)

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id={COMPOSITION_ID['top5-trending']}
        component={CountdownVideo}
        durationInFrames={COUNTDOWN_FRAMES}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={defaultFor('top5-trending', 'Top 5 Trending This Week')}
        calculateMetadata={calculateCountdownMetadata}
      />
      <Composition
        id={COMPOSITION_ID['hidden-gem']}
        component={SpotlightVideo}
        durationInFrames={SPOTLIGHT_FRAMES}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={defaultFor('hidden-gem', 'Hidden Gem of the Week')}
        calculateMetadata={calculateSpotlightMetadata}
      />
      <Composition
        id={COMPOSITION_ID['new-app']}
        component={SpotlightVideo}
        durationInFrames={SPOTLIGHT_FRAMES}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={defaultFor('new-app', 'Open-Source App Spotlight')}
        calculateMetadata={calculateSpotlightMetadata}
      />
      <Composition
        id={COMPOSITION_ID['category-leader']}
        component={SpotlightVideo}
        durationInFrames={SPOTLIGHT_FRAMES}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={defaultFor('category-leader', 'AI & agents Leader')}
        calculateMetadata={calculateSpotlightMetadata}
      />
      <Composition
        id={COMPOSITION_ID['biggest-climbers']}
        component={CountdownVideo}
        durationInFrames={COUNTDOWN_FRAMES}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={defaultFor('biggest-climbers', 'Biggest Climbers This Week')}
        calculateMetadata={calculateCountdownMetadata}
      />
      <Composition
        id={COMPOSITION_ID['weekly-recap']}
        component={CountdownVideo}
        durationInFrames={COUNTDOWN_FRAMES}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={defaultFor('weekly-recap', 'Weekly Open-Source Recap')}
        calculateMetadata={calculateCountdownMetadata}
      />
      <Composition
        id={COMPOSITION_ID['new-entries']}
        component={CountdownVideo}
        durationInFrames={COUNTDOWN_FRAMES}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={defaultFor('new-entries', 'New Entries This Week')}
        calculateMetadata={calculateCountdownMetadata}
      />
    </>
  )
}
