/**
 * dhee-runner-matte — `comfy.matte` concept-segmentation matte runner (SAM 3).
 *
 * Takes one input image + a text CONCEPT ("jar of cookies", "the product",
 * "wallpaper panel") and returns:
 *   - <outputPath>            the product composited on a clean WHITE background
 *                             (the boogu/edit reference — real pixels, no fudge)
 *   - <outputPath _mask.png>  the binary SAM 3 mask (for ffmpeg alpha composites)
 *
 * Wholly in-graph: SAM3_Detect → mask; GetImageSize → EmptyImage(white) →
 * ImageCompositeMasked(product over white). No alpha-PNG dependency (ComfyUI
 * SaveImage drops alpha), no runner-side image libs.
 */
import { mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, resolve, relative } from 'node:path';
import { defineRunner, resolveEndpointUrl, retryTransient } from '@dheeai/runner-sdk';
import { ComfyClient } from './comfyClient.js';

export const manifest = {
  tool: 'comfy.matte',
  version: '0.1.0',
  engineCompat: '>=0.1.0',
  credentials: [],
  displayName: 'Comfy Matte (SAM 3 concept segmentation)',
  description:
    'Concept-prompted segmentation matte via native SAM 3. Input image + text concept → the product on a clean white background (real pixels) plus a binary mask. Used to extract a product for downstream model-compositing or real-pixel overlay.',
  entry: 'dist/index.js',
  permissions: {
    network: ['<comfy-endpoint-host>'],
    filesystem: 'project',
    subprocess: false,
    env: ['COMFY_MODE', 'COMFYUI_BASE_URL', 'ENDPOINT_self_local'],
  },
};

const DESCRIPTION = {
  id: 'comfy.matte',
  displayName: 'Comfy Matte (SAM 3)',
  description: 'SAM 3 concept segmentation → product-on-white + mask.',
  capabilities: ['comfyui', 'segmentation', 'image-matte', 'background-removal'],
  modalities: { input: ['text', 'image'], output: ['image'] },
  costHint: 'local_gpu',
  configSchema: {
    type: 'object',
    required: ['outputPath'],
    properties: {
      outputPath: { type: 'string' },
      maskOutputPath: { type: 'string' },
      concept: { type: 'string' },
      conceptInput: { type: 'string' },
      imageInput: { type: 'string' },
      threshold: { type: 'number' },
      refineIterations: { type: 'integer' },
      ckptName: { type: 'string' },
      endpoint: { type: 'string' },
    },
    additionalProperties: true,
  },
};

function tag(m) {
  return `comfy.matte: ${m}`;
}
function msg(e) {
  return e instanceof Error ? e.message : String(e);
}
function readString(o, k) {
  const v = o[k];
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}
function readNumber(o, k) {
  const v = o[k];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
function projAbs(projectDir, p) {
  if (isAbsolute(p)) return null;
  const root = resolve(projectDir);
  const abs = resolve(root, p);
  const rel = relative(root, abs);
  return rel.startsWith('..') || isAbsolute(rel) ? null : abs;
}

/** product image: config.imageInput names an input id; else the first
 *  image-path string in ctx.inputs (single-image callers). */
function resolveImage(ctx) {
  const cfg = ctx.node.runner.config;
  const key = readString(cfg, 'imageInput');
  if (key && typeof ctx.inputs[key] === 'string') return ctx.inputs[key];
  for (const v of Object.values(ctx.inputs)) {
    if (typeof v === 'string' && /\.(png|jpe?g|webp)$/i.test(v)) return v;
  }
  return undefined;
}

/** concept: config.concept, else a string input named by conceptInput, else
 *  an upstream {imagePrompt}/plain-string. Default 'the product'. */
function resolveConcept(ctx) {
  const cfg = ctx.node.runner.config;
  const direct = readString(cfg, 'concept');
  if (direct) return direct;
  const key = readString(cfg, 'conceptInput');
  if (key && typeof ctx.inputs[key] === 'string') return ctx.inputs[key];
  for (const v of Object.values(ctx.inputs)) {
    if (v && typeof v === 'object' && typeof v.imagePrompt === 'string') return v.imagePrompt;
  }
  return 'the product';
}

async function run(ctx) {
  const cfg = ctx.node.runner.config;

  const outputPath = readString(cfg, 'outputPath');
  if (!outputPath) return { ok: false, error: tag('missing outputPath') };
  const outAbs = projAbs(ctx.projectDir, outputPath);
  if (!outAbs) return { ok: false, error: tag(`outputPath escapes project: ${outputPath}`) };
  const maskRel = readString(cfg, 'maskOutputPath') ?? outputPath.replace(/(\.[a-z0-9]+)?$/i, '_mask.png');
  const maskAbs = projAbs(ctx.projectDir, maskRel);

  const image = resolveImage(ctx);
  if (!image) return { ok: false, error: tag('no input image resolved (set config.imageInput or feed an image path input)') };
  const concept = resolveConcept(ctx);

  const endpointLabel = readString(cfg, 'endpoint') ?? 'self.local';
  const baseUrl = resolveEndpointUrl(endpointLabel);
  if (!baseUrl) return { ok: false, error: tag(`no Comfy endpoint for "${endpointLabel}" (set COMFYUI_BASE_URL or ENDPOINT_self_local)`) };

  const ckpt = readString(cfg, 'ckptName') ?? 'sam3.1_multiplex_fp16.safetensors';
  const threshold = readNumber(cfg, 'threshold') ?? 0.5;
  const refine = readNumber(cfg, 'refineIterations') ?? 2;

  const client = new ComfyClient(baseUrl);
  let uploaded;
  try {
    uploaded = await retryTransient(() => client.uploadFile(image), { signal: ctx.signal, log: ctx.log, label: 'comfy.matte upload' });
  } catch (err) {
    return { ok: false, error: tag(`upload failed (${image}): ${msg(err)}`) };
  }

  const workflow = {
    ckpt: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } },
    img: { class_type: 'LoadImage', inputs: { image: uploaded.name } },
    txt: { class_type: 'CLIPTextEncode', inputs: { clip: ['ckpt', 1], text: concept } },
    sam: {
      class_type: 'SAM3_Detect',
      inputs: { model: ['ckpt', 0], image: ['img', 0], conditioning: ['txt', 0], threshold, refine_iterations: refine, individual_masks: false },
    },
    size: { class_type: 'GetImageSize', inputs: { image: ['img', 0] } },
    white: { class_type: 'EmptyImage', inputs: { width: ['size', 0], height: ['size', 1], batch_size: 1, color: 16777215 } },
    comp: { class_type: 'ImageCompositeMasked', inputs: { destination: ['white', 0], source: ['img', 0], x: 0, y: 0, resize_source: false, mask: ['sam', 0] } },
    savewhite: { class_type: 'SaveImage', inputs: { images: ['comp', 0], filename_prefix: 'matte/onwhite' } },
    m2i: { class_type: 'MaskToImage', inputs: { mask: ['sam', 0] } },
    savemask: { class_type: 'SaveImage', inputs: { images: ['m2i', 0], filename_prefix: 'matte/mask' } },
  };

  ctx.log(tag(`segmenting "${concept}" on ${baseUrl}`));
  let outputs;
  try {
    outputs = await retryTransient(() => client.run(workflow, { signal: ctx.signal, timeoutMs: 10 * 60_000 }), {
      signal: ctx.signal, log: ctx.log, label: 'comfy.matte queue',
    });
  } catch (err) {
    return { ok: false, error: tag(`comfy run failed: ${msg(err)}`) };
  }

  const onwhite = outputs.find((o) => /onwhite/i.test(o.filename));
  const maskOut = outputs.find((o) => /mask/i.test(o.filename));
  if (!onwhite) return { ok: false, error: tag('no product-on-white output returned') };

  try {
    await mkdir(dirname(outAbs), { recursive: true });
    await retryTransient(() => client.download(onwhite, outAbs), { signal: ctx.signal, log: ctx.log, label: 'comfy.matte download onwhite' });
    if (maskOut && maskAbs) {
      await mkdir(dirname(maskAbs), { recursive: true });
      await retryTransient(() => client.download(maskOut, maskAbs), { signal: ctx.signal, log: ctx.log, label: 'comfy.matte download mask' });
    }
  } catch (err) {
    return { ok: false, error: tag(`download failed: ${msg(err)}`) };
  }
  ctx.log(tag(`wrote ${outputPath}${maskOut ? ` + ${maskRel}` : ''}`));

  return {
    ok: true,
    outputPath,
    outputs: [
      { path: outputPath, kind: 'image', metadata: { tool: 'comfy.matte', concept, kind: 'on_white' } },
      ...(maskOut && maskAbs ? [{ path: maskRel, kind: 'image', metadata: { tool: 'comfy.matte', kind: 'mask' } }] : []),
    ],
    metadata: { tool: 'comfy.matte', endpoint: endpointLabel, concept },
  };
}

export const runner = defineRunner({ describe: () => DESCRIPTION, run });
export const runners = [{ manifest, runner }];
