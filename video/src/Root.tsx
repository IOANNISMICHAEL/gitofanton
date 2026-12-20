import React from 'react'
import { Composition } from 'remotion'
import { CountdownVideo } from './compositions/CountdownVideo'
import { SpotlightVideo } from './compositions/SpotlightVideo'
import {
  COMPOSITION_ID,
  COUNTDOWN_FRAMES,
  SAMPLE_DRAFT,
  SPOTLIGHT_FRAMES,
  VIDEO_FPS,
  VIDEO_HEIGHT,
  VIDEO_WIDTH,
  type PostFormat,
  type VideoProps,
} from './types'

const defaultFor = (format: PostFormat, title: string): VideoProps => ({
  draft: { ...SAMPLE_DRAFT, format, title },
})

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
      />
      <Composition
        id={COMPOSITION_ID['hidden-gem']}
        component={SpotlightVideo}
        durationInFrames={SPOTLIGHT_FRAMES}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={defaultFor('hidden-gem', 'Hidden Gem of the Week')}
      />
      <Composition
        id={COMPOSITION_ID['new-app']}
        component={SpotlightVideo}
        durationInFrames={SPOTLIGHT_FRAMES}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={defaultFor('new-app', 'Open-Source App Spotlight')}
      />
      <Composition
        id={COMPOSITION_ID['category-leader']}
        component={SpotlightVideo}
        durationInFrames={SPOTLIGHT_FRAMES}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={defaultFor('category-leader', 'AI & agents Leader')}
      />
      <Composition
        id={COMPOSITION_ID['biggest-climbers']}
        component={CountdownVideo}
        durationInFrames={COUNTDOWN_FRAMES}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={defaultFor('biggest-climbers', 'Biggest Climbers This Week')}
      />
      <Composition
        id={COMPOSITION_ID['weekly-recap']}
        component={CountdownVideo}
        durationInFrames={COUNTDOWN_FRAMES}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={defaultFor('weekly-recap', 'Weekly Open-Source Recap')}
      />
      <Composition
        id={COMPOSITION_ID['new-entries']}
        component={CountdownVideo}
        durationInFrames={COUNTDOWN_FRAMES}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={defaultFor('new-entries', 'New Entries This Week')}
      />
    </>
  )
}
