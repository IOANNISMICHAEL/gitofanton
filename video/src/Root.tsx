import React from 'react'
import { Composition, Still } from 'remotion'
import { CompareCover } from './compositions/CompareCover'
import { CompareVideo } from './compositions/CompareVideo'
import { RepoCover } from './compositions/RepoCover'
import { RepoVideo } from './compositions/RepoVideo'
import {
  COMPARE_COMPOSITION_ID,
  COMPARE_COVER_COMPOSITION_ID,
  COVER_COMPOSITION_ID,
  REPO_COMPOSITION_ID,
  repoTotalFrames,
  type CompareCoverProps,
  type CompareVideoProps,
  type RepoCoverProps,
  type RepoVideoProps,
} from './repo'
import { VIDEO_FPS, VIDEO_HEIGHT, VIDEO_WIDTH } from './types'

const SAMPLE_REPO: RepoVideoProps = {
  spec: {
    date: '2026-12-21',
    name: 'owner/tool',
    tool: 'Tool',
    stars: 1000,
    gain: 100,
    page: { file: 'page.png', width: 1240, height: 8600 },
    tags: [],
    hook: { title: 'Hook', caption: 'Caption', say: 'Hook.' },
    scenes: [],
    outro: { say: 'Outro.' },
  },
  voice: [{ durationSec: 2 }, { durationSec: 2 }],
}

const SAMPLE_COVER: RepoCoverProps = {
  name: 'owner/tool',
  tool: 'Tool',
  tagline: 'Open source tool',
  imageFile: 'cover.png',
}

const SAMPLE_COMPARE: CompareVideoProps = {
  spec: {
    kind: 'compare',
    date: '2026-12-25',
    slot: 2,
    name: 'owner/a|owner/b',
    tool: 'A vs B',
    tags: [],
    hook: { title: 'A vs B', caption: 'Head to head.', say: 'A versus B.' },
    items: [
      { repo: 'owner/a', tool: 'A', stars: 1000, gain: 200, pickIf: 'You want A.', caption: 'Fast.', say: 'Pick A.' },
      { repo: 'owner/b', tool: 'B', stars: 800, gain: 150, pickIf: 'You want B.', caption: 'Simple.', say: 'Pick B.' },
    ],
    verdict: { title: 'Pick by job', caption: 'Side by side.', say: 'Both work.' },
    outro: { say: 'Which one would you pick?' },
  },
  voice: [{ durationSec: 2 }, { durationSec: 2 }, { durationSec: 2 }, { durationSec: 2 }, { durationSec: 2 }],
}

const SAMPLE_COMPARE_COVER: CompareCoverProps = {
  title: 'A vs B',
  tagline: 'Open source comparison',
  items: [
    { tool: 'A', repo: 'owner/a', imageFile: 'cover-0.png' },
    { tool: 'B', repo: 'owner/b', imageFile: 'cover-1.png' },
  ],
}

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id={REPO_COMPOSITION_ID}
        component={RepoVideo}
        durationInFrames={repoTotalFrames(SAMPLE_REPO.voice)}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={SAMPLE_REPO}
        calculateMetadata={({ props }) => ({ durationInFrames: repoTotalFrames(props.voice) })}
      />
      <Still
        id={COVER_COMPOSITION_ID}
        component={RepoCover}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={SAMPLE_COVER}
      />
      <Composition
        id={COMPARE_COMPOSITION_ID}
        component={CompareVideo}
        durationInFrames={repoTotalFrames(SAMPLE_COMPARE.voice)}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={SAMPLE_COMPARE}
        calculateMetadata={({ props }) => ({ durationInFrames: repoTotalFrames(props.voice) })}
      />
      <Still
        id={COMPARE_COVER_COMPOSITION_ID}
        component={CompareCover}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
        defaultProps={SAMPLE_COMPARE_COVER}
      />
    </>
  )
}
