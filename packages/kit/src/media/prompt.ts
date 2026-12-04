// The instructions every image request carries around the person's own prompt. Brand rules are
// not here: a team puts those in its docs, and agents write them into the prompt.

import type { ImageRequest, ProductPromptCard } from './types.ts';

export const UPSCALE_PROMPT =
  'Upscale this image to a higher-resolution output. Preserve the same composition, expression, lighting and natural texture. Add crisp detail without changing identity, smoothing skin, retouching, or adding text or logos.';

export const VARIATIONS_PROMPT =
  'Make a natural variation of this image. Preserve the subject and the overall feel. Vary crop, framing, light, pose, expression or background subtly. Do not add text or logos.';

const EDIT_RULES =
  'The source image is the canvas to edit, not inspiration for a new scene. Make localized changes only to the subjects or objects requested. Preserve all other regions and their geometry: the exact background, surfaces, other objects, people, clothing, pose, expression, natural skin texture, camera angle, crop, layout, light and colours. Do not rebuild the scene, drop existing props, or add decoration unless asked.';

const EDIT_LOOK =
  'Match the source image’s rendering character as well as its composition unless a different style is asked for: its medium, grain, tonal range, material and skin texture, lens perspective and depth of field. Integrate edits into the existing light, contact shadows and reflections, at the source’s level of sharpness rather than a polished render finish.';

const MODEL_NEW_RULES =
  'Use the approved model reference images (including multi-view turnaround sheets) only for the person’s identity, face, hair and build. Follow the prompt for pose, expression, clothing and scene. Never copy a split-grid layout, turnaround panels, studio grey background or reference props.';

const MODEL_EDIT_RULES =
  'Use the approved model reference images only for the requested identity and appearance. Preserve expression, smile, gaze, pose, clothing, camera, light and background from the source unless asked otherwise. Never copy a split-grid layout or studio reference background.';

const PRODUCT_ROLE_RULES =
  'Product packshots specify manufactured geometry, materials, intrinsic colours, closure and artwork. Preserve proportions and verified physical size, including the referenced closure. Net contents are not dimensions. Use each packshot only for its product’s packaging identity, and integrate selected products naturally into the scene.';

/** Verified product facts block included alongside product packshots. */
export function productCardText(product: ProductPromptCard): string {
  const parts = [product.handle ? `${product.name} (@${product.handle})` : product.name];
  if (product.size) parts.push(`Net contents: ${product.size}`);
  if (product.format) parts.push(`Format: ${product.format}`);
  if (product.packDimensions) {
    const { containerHeightMm, containerDiameterMm } = product.packDimensions;
    parts.push(
      `Verified bare-container dimensions: ${containerHeightMm} mm high × ${containerDiameterMm} mm diameter, excluding lid, sprayer and other closure parts. Preserve closure geometry from the packshot; not assembled dimensions`,
    );
  }
  if (product.labelText) parts.push(`On-pack words: "${product.labelText}"`);
  return `${parts.join('. ')}.`;
}

/** The full text sent with an image request. */
export function imagePromptText(req: ImageRequest, dimensions?: string): string {
  const editing = Boolean(req.source);
  const refs = req.references.length > 0;
  const hasModels = (req.models?.length ?? 0) > 0;
  const hasProducts = (req.products?.length ?? 0) > 0;
  const cards = req.productCards ?? [];
  const productBlock = cards.length
    ? [
        cards.map(productCardText).join('\n\n'),
        'Use supplied product facts and packshots for packaging identity. Depict the selected products with their referenced packaging and artwork, including the entire containers and closures. Names and scents are label information. Do not infer ingredients, props or benefit claims.',
      ].join('\n\n')
    : '';
  return [
    req.prompt.trim(),
    productBlock,
    `Target output aspect ratio: ${req.aspectRatio}.`,
    dimensions ? `Target output image dimensions: ${dimensions} pixels.` : req.imageSize ? `Target output image size: ${req.imageSize}.` : '',
    req.variantCount > 1
      ? editing
        ? `Variant ${req.variantIndex} of ${req.variantCount}. Apply only the requested edit; keep the source composition, crop, light and background across variants.`
        : hasProducts
          ? `Variant ${req.variantIndex} of ${req.variantCount}. Follow the brief and preserve product identity across variants.`
          : `Variant ${req.variantIndex} of ${req.variantCount}. Keep the brief consistent and vary pose, framing, light or crop naturally.`
      : editing
        ? 'Create one final output. Preserve the source as closely as the prompt allows.'
        : 'Create one final output.',
    hasModels ? (editing ? MODEL_EDIT_RULES : MODEL_NEW_RULES) : '',
    editing ? EDIT_RULES : '',
    editing ? EDIT_LOOK : '',
    refs
      ? editing
        ? 'Use the additional reference images as supporting input for the requested change. Reproduce specifically requested elements (a logo, text, object, product, material or colour) accurately. Do not copy unrelated people, clothing, backgrounds or details.'
        : 'Use the reference images as visual inspiration: let their photographic character, light, setting and composition guide the result, following the prompt. Reproduce a product or logo shown in them accurately.'
      : '',
    hasProducts ? PRODUCT_ROLE_RULES : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}
