"""Make one 1024x1024 picture from a text prompt with FLUX.2 klein 4B, as /out/picture.png.

In the GPU sandbox image as /examples/flux2-klein.py; a project starts it with

    import runpy
    runpy.run_path("/examples/flux2-klein.py", run_name="__main__")

The arguments are the prompt, or @<file> to read it from a file in the project. The model is read from
/weights and nothing is fetched. Its parts go on the card one at a time, because the card holds one large
part but not both.

Its output is the run's log, so it prints.
"""

import os

# Read when the libraries below are imported. Loading bars would fill the part of the log that comes back.
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TQDM_DISABLE"] = "1"

import gc
import subprocess
import sys
import time
from pathlib import Path

import torch
from diffusers import Flux2KleinPipeline

WEIGHTS = Path("/weights")
WORK = Path("/work")
# One line per file of the model: checksum, size, path under /weights.
FILE_LIST = Path(__file__).with_name("flux2-klein-4b.files")
SIDE = 1024
STEPS = 4
MIB = 2**20
# Free card memory PyTorch leaves alone: CUDA's own use beside it, and the last stretch before the card is
# full, where WSL already spills into Windows memory instead of refusing.
SET_ASIDE_MIB = 1_300
# PyTorch's measured peak for one picture of this size, plus SET_ASIDE_MIB and a margin.
NEEDED_MIB = 10_500
# The sandbox sends back no larger file.
MAX_PICTURE_BYTES = 4_000_000


def read_prompt(args: list[str]) -> str:
    prompt = " ".join(args)
    if prompt.startswith("@"):
        prompt = (WORK / prompt[1:]).read_text()
    return prompt.strip()


def weights_problem() -> str | None:
    """What is wrong with the model's files, by name and size; wrong contents are not noticed."""
    if not WEIGHTS.is_dir():
        return f"{WEIGHTS} is not there: the operator has not set PLAYGROUND_GPU_WEIGHTS"
    rows = [line.split() for line in FILE_LIST.read_text().splitlines()]
    files = [(WEIGHTS / name, int(size)) for _, size, name in rows]
    try:
        if not any(WEIGHTS.iterdir()):
            return f"{WEIGHTS} is empty: the model has not been downloaded"
        for path, size in files:
            found = path.stat().st_size
            if found != size:
                return f"{path} is {found} bytes, not {size}: the model's download is not complete"
        for path, _ in files:
            with path.open("rb") as file:
                file.read(1)
    except FileNotFoundError as error:
        return f"{error.filename} is missing: the model's download is not complete"
    except PermissionError as error:
        return f"{error.filename} can't be read by the sandbox's user"
    return None


def free_card_mib() -> int:
    """As nvidia-smi sees it: on WSL, PyTorch's own figure leaves out what other programs hold."""
    query = ["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"]
    return int(subprocess.run(query, check=True, capture_output=True, text=True).stdout)


def load(**left_out: None) -> Flux2KleinPipeline:
    """The model without the parts named, straight onto the card."""
    return Flux2KleinPipeline.from_pretrained(WEIGHTS, torch_dtype=torch.bfloat16, device_map="cuda", **left_out)


def free_card_memory() -> None:
    gc.collect()
    torch.cuda.empty_cache()


@torch.inference_mode()
def make_picture(prompt: str):
    pipe = load(transformer=None, vae=None)
    prompt_embeds, _ = pipe.encode_prompt(prompt)
    del pipe
    free_card_memory()

    pipe = load(text_encoder=None, tokenizer=None)
    latents = pipe(
        prompt_embeds=prompt_embeds,
        height=SIDE,
        width=SIDE,
        num_inference_steps=STEPS,
        guidance_scale=1.0,
        generator=torch.Generator("cuda").manual_seed(0),
        output_type="latent",
    ).images
    pipe.transformer = None
    free_card_memory()

    pixels = pipe.vae.decode(latents, return_dict=False)[0]
    return pipe.image_processor.postprocess(pixels)[0]


def main() -> None:
    started = time.monotonic()
    prompt = read_prompt(sys.argv[1:])
    if not prompt:
        sys.exit('No prompt. Pass one with --args "a red fox asleep in snow", or --args @prompt.txt for a file.')
    if problem := weights_problem():
        sys.exit(f"No picture: {problem}.")
    free = free_card_mib()
    if free < NEEDED_MIB:
        sys.exit(f"No picture: {free} MiB of card memory is free and it needs {NEEDED_MIB} MiB.")
    # Past this PyTorch raises an error.
    limit = (free - SET_ASIDE_MIB) * MIB
    torch.cuda.set_per_process_memory_fraction(limit / torch.cuda.get_device_properties(0).total_memory)

    picture = make_picture(prompt)

    # A run stopped here sends back whole files only: names with a leading dot are skipped.
    unfinished = Path(".picture.png")
    picture.save(unfinished)
    size = unfinished.stat().st_size
    if size > MAX_PICTURE_BYTES:
        sys.exit(f"No picture: it is {size} bytes, and at most {MAX_PICTURE_BYTES} come back.")
    unfinished.rename("picture.png")
    peak = torch.cuda.max_memory_reserved() // MIB
    print(f"picture.png made in {time.monotonic() - started:.0f} s; PyTorch held at most {peak} MiB of card memory")


if __name__ == "__main__":
    main()
