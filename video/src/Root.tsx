import React from 'react'
import { Composition } from 'remotion'
import { RepoVideo } from './compositions/RepoVideo'
import { REPO_COMPOSITION_ID, repoTotalFrames, type RepoVideoProps } from './repo'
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

export const RemotionRoot: React.FC = () => {
  return (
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
  )
}
