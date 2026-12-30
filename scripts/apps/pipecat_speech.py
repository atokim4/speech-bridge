"""Pipecat: OpenAITTSService in a real pipeline, base_url argument moved. argv: text out(raw pcm 24 kHz)"""
import asyncio, os, sys
from pipecat.frames.frames import EndFrame, ErrorFrame, TTSAudioRawFrame, TTSSpeakFrame
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.runner import PipelineRunner
from pipecat.pipeline.task import PipelineParams, PipelineTask
from pipecat.processors.frame_processor import FrameProcessor
from pipecat.services.openai.tts import OpenAITTSService

class Sink(FrameProcessor):
    pcm = b""; errors = []
    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, TTSAudioRawFrame):
            assert frame.sample_rate == 24000 and frame.num_channels == 1
            Sink.pcm += frame.audio
        await self.push_frame(frame, direction)

async def main():
    tts = OpenAITTSService(api_key="sk-local", base_url=os.environ["OPENAI_BASE_URL"])
    task = PipelineTask(Pipeline([tts, Sink()]), params=PipelineParams(audio_out_sample_rate=24000))
    @task.event_handler("on_pipeline_error")
    async def _(t, f: ErrorFrame): Sink.errors.append(f.error)
    await task.queue_frames([TTSSpeakFrame(sys.argv[1]), EndFrame()])
    await PipelineRunner(handle_sigint=False).run(task)
    if Sink.errors or not Sink.pcm: sys.exit(f"no audio: {Sink.errors}")
    open(sys.argv[2], "wb").write(Sink.pcm)
asyncio.run(main())
