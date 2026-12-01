import { z } from 'zod';

const timestamp = z.string().regex(/^\d{1,30}$/);
const channel = z.number().int().min(0).max(65535);
const timeRange = z.object({ startNs: timestamp, endNs: timestamp });
const seconds = z
  .number()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER / 1e9);
const secondsRange = z.strictObject({ start: seconds, end: seconds });
const playbackRange = z.union([secondsRange, z.strictObject({ start: timestamp, end: timestamp })]);
const objectId = z.string().min(1).max(200);
const color = z.string().regex(/^#[0-9a-f]{6}$/i);
export const maxModelParts = 200;
export const maxModelJoints = 128;
const xyz = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const modelAxesPlacement = z.enum(['off', 'corner', 'origin']);
export type ModelAxesPlacement = z.infer<typeof modelAxesPlacement>;
export const selectedFace = z.object({
  kind: z.enum(['surface', 'planar', 'triangle']),
  index: z.number().int().nonnegative(),
  triangleCount: z.number().int().positive(),
  normal: xyz,
  localNormal: xyz.optional(),
});
export const selectedPart = z.object({
  objectId,
  objectName: z.string().max(200),
  coordinates: xyz,
  localCoordinates: xyz.optional(),
  face: selectedFace.optional(),
});
export type SelectedPart = z.infer<typeof selectedPart>;
export const selectionKey = ({
  objectId,
  face,
}: {
  objectId: string;
  face?: Pick<NonNullable<SelectedPart['face']>, 'kind' | 'index'>;
}) => (face ? `${objectId}/${face.kind}/${face.index}` : objectId);
const facePair = z.tuple([objectId, objectId]);
export function selectedFacePair(parts?: SelectedPart[]): [string, string] {
  if (
    parts?.length !== 2 ||
    !parts.every((part) => part.face) ||
    selectionKey(parts[0]) === selectionKey(parts[1])
  )
    throw new Error(
      'Select two different faces. Option-click (Alt-click) the first face, then Shift-Option-click (Shift-Alt-click) the second.',
    );
  return [selectionKey(parts[0]), selectionKey(parts[1])];
}
const measuredFace = z.object({
  id: objectId,
  objectName: z.string().max(200),
});
const faceMeasurement = z.object({
  method: z.literal('minimum_surface_distance'),
  faces: z.tuple([measuredFace, measuredFace]),
  distance: z.number().finite().nonnegative(),
  unit: z.enum(['m', 'mm', 'model units']),
  worldDelta: xyz,
});
export type FaceMeasurement = z.infer<typeof faceMeasurement>;
const modelJoint = z.object({
  id: objectId,
  name: z.string().max(200),
  unit: z.enum(['rad', 'm']),
  min: z.number().finite(),
  max: z.number().finite(),
  value: z.number().finite(),
});
export type ModelJoint = z.infer<typeof modelJoint>;
export const sharedItem = z.object({
  id: objectId,
  label: z.string().min(1).max(300),
  details: z.string().max(4096).optional(),
});
export type SharedItem = z.infer<typeof sharedItem>;

const mcapColumns = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional();
const mcapPane = z
  .object({
    channelId: channel,
    field: z.string().min(1).max(120).optional(),
    fullWidth: z.boolean().optional().describe('Span the entire row in the recording preview.'),
  })
  .strict();
export const mcapLayout = z.union([
  z
    .object({
      panes: z.array(mcapPane).max(16),
      columns: mcapColumns,
    })
    .strict(),
  z.object({ allTopics: z.literal(true), columns: mcapColumns }).strict(),
]);
export type McapPane = z.infer<typeof mcapPane>;
export type McapLayout = z.infer<typeof mcapLayout>;

const viewIndex = z.number().int().nonnegative();
const viewName = z.string().min(1).max(1024);
const viewFilter = z.string().max(256);
const containerPath = z.string().min(1).max(4096);
export const containerNavigation = z.object({
  kind: z.enum(['archive', 'folder']),
  folder: z.string().max(4096),
  filter: viewFilter,
  entries: z.array(z.object({ path: containerPath, directory: z.boolean() })).max(100),
  entryCount: viewIndex,
  canGoUp: z.boolean(),
  selected: containerPath.optional(),
});
export type ContainerNavigation = z.infer<typeof containerNavigation>;
const mlSection = z.enum(['operators', 'tensors', 'metadata']);
const mlItem = z.object({ id: viewName, name: z.string().max(300) });
export const binaryWindowLimit = 512;
const tableSort = z.strictObject({ column: viewName, direction: z.enum(['asc', 'desc']) });
const textNavigation = z.object({
  line: viewIndex.positive(),
  lineCount: viewIndex.positive(),
  wrap: z.boolean(),
  find: viewFilter.optional(),
});

export const viewerContext = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('model'),
    objects: z
      .array(
        z.object({
          id: objectId,
          name: z.string().max(200),
          color: color.optional(),
          textured: z.boolean().optional(),
          editableSurfaces: z.number().int().positive().optional(),
          usdPrimPath: z.string().max(4096).optional(),
          rhinoObjectId: z.string().max(36).optional(),
          node: z.number().int().nonnegative().optional(),
          primitive: z.number().int().nonnegative().optional(),
          visible: z.boolean().optional(),
        }),
      )
      .max(maxModelParts),
    highlightedPart: objectId.optional(),
    isolatedPart: objectId.optional(),
    joints: z.array(modelJoint).max(maxModelJoints).optional(),
    canRotate: z.literal(true).optional(),
    stlBounds: z.object({ min: xyz, max: xyz }).optional(),
    objBounds: z.object({ min: xyz, max: xyz }).optional(),
    axes: modelAxesPlacement.optional(),
  }),
  z.object({
    kind: z.literal('mcap'),
    timestampNs: timestamp.optional(),
    topicChannelId: channel.optional(),
    cameraChannelId: channel.optional(),
    range: timeRange.optional(),
    channelIds: z.array(channel).max(200).optional(),
    cameraChannelIds: z.array(channel).max(200).optional(),
    plotChannelIds: z.array(channel).max(200).optional(),
    layout: mcapLayout.optional(),
    playing: z.boolean().optional(),
    loop: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('image'),
    zoom: z.number().positive(),
    sizing: z.enum(['fit', 'actual', 'custom']),
    page: z.number().int().nonnegative().optional(),
    pageCount: z.number().int().positive().optional(),
    frame: z.number().int().nonnegative().optional(),
    frameCount: z.number().int().positive().optional(),
  }),
  z.object({
    kind: z.literal('media'),
    media: z.enum(['audio', 'video']),
    time: seconds,
    duration: seconds.optional(),
    playing: z.boolean(),
    loop: z.boolean(),
    volume: z.number().min(0).max(1),
    range: secondsRange.optional(),
  }),
  z.object({
    kind: z.literal('bag'),
    topic: viewName.optional(),
    timestampNs: timestamp,
    startNs: timestamp,
    endNs: timestamp,
    index: z.number().int().nonnegative(),
    messageCount: z.number().int().positive(),
    playing: z.boolean(),
    loop: z.boolean(),
    range: timeRange.optional(),
  }),
  z.object({
    kind: z.literal('container'),
    entry: z.string().max(4096).optional(),
    entryFormat: z.string().max(80).optional(),
    textPreview: z.string().max(4096).optional(),
    textView: textNavigation.optional(),
  }),
  textNavigation.extend({ kind: z.literal('text') }),
  z.object({
    kind: z.literal('table'),
    table: viewName.optional(),
    tables: z.array(viewName).max(500),
    columns: z.array(viewName).max(128),
    visibleColumns: z.array(viewName).max(128).optional(),
    offset: viewIndex,
    rowCount: viewIndex,
    more: z.boolean(),
    filter: viewFilter.optional(),
    sort: tableSort.optional(),
    row: viewIndex.positive().optional(),
    rowId: viewName.optional(),
    editableColumns: z.array(viewName).max(128).optional(),
    column: viewName.optional(),
  }),
  z.object({
    kind: z.literal('array'),
    dataset: viewName,
    datasets: z
      .array(
        z.object({
          name: viewName,
          dtype: z.string().max(160).optional(),
          shape: z.array(viewIndex).max(64).optional(),
          previewCount: viewIndex,
        }),
      )
      .max(500),
    index: viewIndex,
    length: viewIndex,
  }),
  z.object({
    kind: z.literal('map'),
    features: z.array(z.object({ id: objectId, name: z.string().max(300) })).max(200),
    scale: z.number().positive(),
    offset: z.tuple([z.number(), z.number()]),
    featureId: objectId.optional(),
    attributes: z.string().max(4000).optional(),
  }),
  z.object({
    kind: z.literal('ml'),
    hasDescriptionField: z.boolean().optional(),
    graph: viewIndex.optional(),
    graphs: z.array(z.string().max(300)).max(256),
    section: mlSection.optional(),
    sections: z.array(mlSection).max(3),
    filter: viewFilter,
    offset: viewIndex,
    itemCount: viewIndex,
    items: z.array(mlItem).max(100),
    item: mlItem
      .extend({
        type: z.string().max(300).optional(),
        shape: z.string().max(600).optional(),
        inputs: z.array(z.string().max(300)).max(48).optional(),
        outputs: z.array(z.string().max(300)).max(48).optional(),
        details: z.string().max(4000).optional(),
      })
      .optional(),
  }),
  z.object({
    kind: z.literal('binary'),
    offset: viewIndex,
    length: viewIndex.max(binaryWindowLimit),
    size: viewIndex,
  }),
]);

const setColor = z.object({ kind: z.literal('set_color'), objectId, color }).strict();
const setFaceColor = z
  .object({
    kind: z.literal('set_face_color'),
    objectId,
    faceIndex: z.number().int().nonnegative(),
    color,
  })
  .strict();
const rotateModel = z
  .object({ kind: z.literal('rotate_model'), axis: z.enum(['x', 'y', 'z']) })
  .strict();
export const modelEditAction = z.discriminatedUnion('kind', [setColor, setFaceColor, rotateModel]);
export const modelViewPresets = [
  'perspective',
  'front',
  'right',
  'back',
  'left',
  'top',
  'bottom',
] as const;
export type ModelViewPreset = (typeof modelViewPresets)[number];
export const modelViewAction = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('fit_model') }),
  z.strictObject({
    kind: z.literal('zoom_model'),
    direction: z.enum(['in', 'out']),
    factor: z.number().gt(1).max(4).optional().describe('Zoom multiplier. Defaults to 1.25.'),
  }),
  z.strictObject({ kind: z.literal('focus_model_part'), objectId }),
  z.strictObject({
    kind: z.literal('orbit_model'),
    azimuth: z.number().min(-360).max(360).optional().describe('Degrees toward the right side.'),
    elevation: z.number().min(-180).max(180).optional().describe('Degrees toward the top.'),
  }),
  z.strictObject({
    kind: z.literal('pan_model'),
    x: z.number().min(-2).max(2).describe('Viewport widths to move the camera to the right.'),
    y: z.number().min(-2).max(2).describe('Viewport heights to move the camera up.'),
  }),
  z.strictObject({ kind: z.literal('set_model_view'), view: z.enum(modelViewPresets) }),
  z.strictObject({ kind: z.literal('isolate_model_part'), objectId }),
  z.strictObject({ kind: z.literal('show_model_parts') }),
]);
export type ModelViewAction = z.infer<typeof modelViewAction>;
export const imageViewAction = z.strictObject({
  kind: z.literal('image_view'),
  zoom: z.enum(['in', 'out', 'fit', 'actual']).optional(),
  pan: z
    .strictObject({ x: z.number().min(-4).max(4), y: z.number().min(-4).max(4) })
    .optional()
    .describe('Scroll by viewport fractions. Positive values scroll right or down.'),
  page: z.number().int().nonnegative().optional().describe('Zero-based page, layer, or plane.'),
  frame: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('Zero-based frame or slice in the current page.'),
});
export const playbackAction = z.strictObject({
  kind: z.literal('playback'),
  playing: z.boolean().optional(),
  seek: z
    .union([seconds, timestamp])
    .optional()
    .describe(
      'Seconds from the start or an absolute recording timestamp in nanoseconds as a string.',
    ),
  range: playbackRange
    .nullable()
    .optional()
    .describe('Preview range. Use null to restore the full timeline.'),
  loop: z.boolean().optional(),
  volume: z.number().min(0).max(1).optional().describe('Audio or video volume from 0 to 1.'),
  step: z
    .enum(['previous', 'next'])
    .optional()
    .describe('Step one frame or decoded message and pause.'),
});
export type ImageViewAction = z.infer<typeof imageViewAction>;
export type PlaybackAction = z.infer<typeof playbackAction>;
const textViewAction = z.strictObject({
  kind: z.literal('text_view'),
  find: viewFilter.optional().describe('Search for literal text. Empty text clears the search.'),
  match: z.enum(['next', 'previous']).optional(),
  line: viewIndex.positive().optional().describe('One-based preview line.'),
  wrap: z.boolean().optional(),
});
const tableViewAction = z.strictObject({
  kind: z.literal('table_view'),
  table: viewName.optional(),
  offset: viewIndex.max(1_000_000_000).optional().describe('Zero-based start of the page.'),
  filter: viewFilter.optional().describe('Search visible rows on the current page.'),
  sort: tableSort.nullable().optional().describe('Sort visible rows on the current page.'),
  columns: z
    .array(viewName)
    .min(1)
    .max(128)
    .nullable()
    .optional()
    .describe('Choose visible columns, or null for all.'),
  row: viewIndex
    .positive()
    .max(1_000_000_000)
    .optional()
    .describe('One-based source row number, before view filtering or sorting.'),
  column: viewName.optional().describe('Choose a cell in the requested or selected row.'),
});
const arrayViewAction = z.strictObject({
  kind: z.literal('array_view'),
  dataset: viewName.optional(),
  index: viewIndex.optional().describe('Zero-based flat index in the decoded preview.'),
  length: viewIndex
    .positive()
    .max(256)
    .optional()
    .describe('Maximum values to display from that index.'),
});
const mapViewAction = z.strictObject({
  kind: z.literal('map_view'),
  zoom: z.enum(['in', 'out', 'fit']).optional(),
  pan: z
    .strictObject({ x: z.number().min(-4).max(4), y: z.number().min(-4).max(4) })
    .optional()
    .describe('Move the map by viewport fractions. Positive values move it right or down.'),
  featureId: objectId.optional(),
  focus: z.boolean().optional().describe('Frame the requested or selected feature.'),
});
const mlViewAction = z.strictObject({
  kind: z.literal('ml_view'),
  graph: viewIndex.optional().describe('Zero-based graph index.'),
  section: mlSection.optional(),
  filter: viewFilter.optional(),
  offset: viewIndex.optional().describe('Zero-based index in the filtered section.'),
  itemId: viewName
    .optional()
    .describe('Operator, tensor, or metadata ID from the inspection view.'),
});
const containerViewAction = z.strictObject({
  kind: z.literal('container_view'),
  filter: viewFilter
    .optional()
    .describe('Search archived paths or the current folder. Empty text clears the filter.'),
  open: containerPath
    .optional()
    .describe('An entry path from the current browser. Use in the open tab.'),
  navigate: z
    .enum(['up', 'root'])
    .optional()
    .describe('Move up one level or return to the browser root in the open tab.'),
});
const binaryViewAction = z.strictObject({
  kind: z.literal('binary_view'),
  offset: viewIndex.optional().describe('Absolute, zero-based file byte offset.'),
  length: viewIndex
    .positive()
    .max(binaryWindowLimit)
    .optional()
    .describe('Maximum bytes to display.'),
});
export const previewViewAction = z.discriminatedUnion('kind', [
  setColor,
  z
    .object({
      kind: z.literal('highlight_part'),
      objectId,
      face: selectedFace.pick({ kind: true, index: true }).strict().optional(),
    })
    .strict(),
  z.object({ kind: z.literal('clear_highlight') }).strict(),
  z.strictObject({ kind: z.literal('set_model_axes'), placement: modelAxesPlacement }),
  ...modelViewAction.options,
  imageViewAction,
  playbackAction,
  textViewAction,
  tableViewAction,
  arrayViewAction,
  mapViewAction,
  mlViewAction,
  containerViewAction,
  binaryViewAction,
  z.object({ kind: z.literal('measure_faces') }).strict(),
  z
    .object({ kind: z.literal('set_joint'), jointId: objectId, value: z.number().finite() })
    .strict(),
  z
    .object({
      kind: z.literal('mcap_view'),
      timestampNs: timestamp.optional(),
      cameraChannelId: channel.optional(),
      range: timeRange.nullable().optional(),
      channelIds: z.array(channel).max(200).optional(),
      layout: mcapLayout.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('mcap_sample'),
      channelId: channel,
      startNs: timestamp.optional(),
      endNs: timestamp.optional(),
      limit: z.number().int().min(1).max(20).optional(),
    })
    .strict(),
  z.object({ kind: z.literal('capture') }).strict(),
  z.object({ kind: z.literal('undo') }).strict(),
]);
const viewAction = z.discriminatedUnion('kind', [
  ...previewViewAction.options,
  setFaceColor,
  rotateModel,
]);
export const viewCommand = z.object({
  id: z.string().uuid(),
  action: viewAction,
  measurementFaces: facePair.optional(),
  save: z.literal(true).optional(),
});
const viewSample = z.object({
  timestampNs: timestamp,
  channelId: channel,
  value: z.string().max(2000),
});
export const viewResult = z.object({
  id: z.string().uuid(),
  message: z.string().max(300),
  error: z.boolean().optional(),
  measurement: faceMeasurement.optional(),
  samples: z.array(viewSample).max(20).optional(),
});
export const viewIdentity = z.object({
  viewId: z.string().uuid(),
  revision: z.string().min(1).max(200),
});
export const viewSnapshot = z.object({
  name: z.string().min(1).max(512),
  format: z.string().min(1).max(80),
  size: z.number().int().nonnegative(),
  context: viewerContext.nullable(),
  container: containerNavigation.optional(),
  selected: z
    .object({
      objectId: objectId.optional(),
      objectName: z.string().max(200).optional(),
      face: selectedFace.optional(),
      coordinates: z
        .tuple([z.number().finite(), z.number().finite(), z.number().finite()])
        .optional(),
      parts: z.array(selectedPart).min(1).max(maxModelParts).optional(),
      timestampNs: timestamp.optional(),
      channelId: channel.optional(),
      item: sharedItem.optional(),
    })
    .optional(),
  recording: z
    .object({
      startNs: timestamp,
      endNs: timestamp,
      topics: z
        .array(z.object({ id: channel, name: z.string().max(300), schema: z.string().max(300) }))
        .max(200),
    })
    .optional(),
});
export const viewImage = z
  .string()
  .max(275000)
  .regex(/^\/9j\/[a-zA-Z0-9+/]+={0,2}$/);

export type ViewerContext = z.infer<typeof viewerContext>;
export type ViewAction = z.infer<typeof viewAction>;
export type ViewCommand = z.infer<typeof viewCommand>;
export type ViewResult = z.infer<typeof viewResult>;
export type ViewSample = z.infer<typeof viewSample>;
export type ViewIdentity = z.infer<typeof viewIdentity>;
export type ViewSnapshot = z.infer<typeof viewSnapshot>;

export function validateViewAction(
  context: ViewerContext | null,
  action: ViewAction,
  container?: ContainerNavigation,
) {
  switch (action.kind) {
    case 'ml_view':
      if (context?.kind !== 'ml') throw new Error('Open an ML model to inspect it.');
      return;
    case 'container_view':
      if (!container) throw new Error('Open an archive or folder to navigate its entries.');
      if (
        Number(action.filter !== undefined) +
          Number(action.open !== undefined) +
          Number(action.navigate !== undefined) !==
        1
      )
        throw new Error('Choose one filter or navigation action.');
      return;
    case 'binary_view':
      if (context?.kind !== 'binary')
        throw new Error('Open a binary preview to change its byte range.');
      if (action.offset === undefined && action.length === undefined)
        throw new Error('Choose an offset or window length.');
      if (action.offset !== undefined && action.offset >= Math.max(1, context.size))
        throw new Error('That offset is outside the file.');
      return;
    case 'text_view':
      if (context?.kind !== 'text' && !(context?.kind === 'container' && context.textView))
        throw new Error('Open text to change its view.');
      if (action.line !== undefined && (action.find !== undefined || action.match !== undefined))
        throw new Error('Choose a line or a search.');
      if (
        action.line === undefined &&
        action.find === undefined &&
        action.match === undefined &&
        action.wrap === undefined
      )
        throw new Error('Choose a line, search, or wrap setting.');
      return;
    case 'table_view':
      if (context?.kind !== 'table') throw new Error('Open a table to change its view.');
      return;
    case 'array_view':
      if (context?.kind !== 'array') throw new Error('Open an array to change its view.');
      return;
    case 'map_view':
      if (context?.kind !== 'map') throw new Error('Open a map to change its view.');
      return;
    case 'image_view':
      if (context?.kind !== 'image') throw new Error('Open an image to change its view.');
      if (
        action.zoom === undefined &&
        action.pan === undefined &&
        action.page === undefined &&
        action.frame === undefined
      )
        throw new Error('Choose an image zoom, pan, page, or frame.');
      if (action.page !== undefined && action.page >= (context.pageCount ?? 0))
        throw new Error('That image page is unavailable.');
      if (
        action.frame !== undefined &&
        (action.page === undefined || action.page === context.page) &&
        action.frame >= (context.frameCount ?? 0)
      )
        throw new Error('That image frame is unavailable.');
      return;
    case 'playback':
      if (context?.kind !== 'media' && context?.kind !== 'mcap' && context?.kind !== 'bag')
        throw new Error('Open audio, video, or a recording to control playback.');
      if (
        action.playing === undefined &&
        action.seek === undefined &&
        action.range === undefined &&
        action.loop === undefined &&
        action.volume === undefined &&
        action.step === undefined
      )
        throw new Error('Choose a playback change.');
      if (action.step && (action.seek !== undefined || action.playing !== undefined))
        throw new Error('Choose a seek, playback state, or frame step.');
      if (context.kind !== 'media' && action.volume !== undefined)
        throw new Error('Volume is available for audio and video files.');
      if (
        context.kind === 'media' &&
        (typeof action.seek === 'string' || typeof action.range?.start === 'string')
      )
        throw new Error('Use seconds for audio and video playback.');
      if (
        action.step &&
        (context.kind === 'mcap' || (context.kind === 'media' && context.media === 'audio'))
      )
        throw new Error('Frame stepping is available for video files and decoded ROS messages.');
      return;
    case 'measure_faces':
      if (context?.kind !== 'model') throw new Error('Open a model to measure two faces.');
      return;
    case 'clear_highlight':
      if (context?.kind !== 'model') throw new Error('Open a model to clear its highlight.');
      return;
    case 'set_model_axes':
      if (context?.kind !== 'model') throw new Error('Open a 3D model to show its axes.');
      return;
    case 'fit_model':
    case 'zoom_model':
    case 'pan_model':
    case 'set_model_view':
      if (context?.kind !== 'model') throw new Error('Open a 3D model to change its camera.');
      return;
    case 'orbit_model':
      if (context?.kind !== 'model') throw new Error('Open a 3D model to change its camera.');
      if (!action.azimuth && !action.elevation) throw new Error('Provide an orbit angle.');
      return;
    case 'show_model_parts':
      if (context?.kind !== 'model') throw new Error('Open a 3D model to show its parts.');
      return;
    case 'isolate_model_part':
    case 'focus_model_part':
    case 'highlight_part':
      if (
        context?.kind !== 'model' ||
        !context.objects.some(({ id, visible }) => id === action.objectId && visible !== false)
      )
        throw new Error('That part is unavailable in this preview.');
      if (
        action.kind !== 'isolate_model_part' &&
        context.isolatedPart &&
        context.isolatedPart !== action.objectId
      )
        throw new Error('That part is hidden by isolation. Show all parts first.');
      return;
    case 'rotate_model':
      if (context?.kind !== 'model' || !context.canRotate)
        throw new Error('This model cannot be rotated in place.');
      return;
    case 'set_color':
      if (
        context?.kind !== 'model' ||
        !context.objects.some((object) => object.id === action.objectId && object.color)
      )
        throw new Error('That part cannot be recolored in this preview.');
      return;
    case 'set_face_color': {
      const mesh =
        context?.kind === 'model' && context.objects.find(({ id }) => id === action.objectId);
      if (!mesh || action.faceIndex >= (mesh.editableSurfaces ?? 0))
        throw new Error('That face cannot be recolored in this preview.');
      return;
    }
    case 'set_joint': {
      const joint =
        context?.kind === 'model' && context.joints?.find(({ id }) => id === action.jointId);
      if (!joint) throw new Error('That joint is unavailable in this preview.');
      if (action.value < joint.min || action.value > joint.max)
        throw new Error(`Joint value must be between ${joint.min} and ${joint.max} ${joint.unit}.`);
      return;
    }
    case 'mcap_view':
      if (context?.kind !== 'mcap') throw new Error('This preview is not an MCAP recording.');
      if (
        action.cameraChannelId !== undefined &&
        !context.cameraChannelIds?.includes(action.cameraChannelId)
      )
        throw new Error('That camera is unavailable in this preview.');
      if (
        action.timestampNs === undefined &&
        action.cameraChannelId === undefined &&
        action.range === undefined &&
        action.channelIds === undefined &&
        action.layout === undefined
      )
        throw new Error('Choose a layout, camera, time, range, or topic filter.');
      return;
    case 'mcap_sample':
      if (context?.kind !== 'mcap') throw new Error('This preview is not an MCAP recording.');
      return;
    case 'capture':
      if (context?.kind !== 'model' && context?.kind !== 'mcap')
        throw new Error('This preview does not support image capture.');
      return;
    case 'undo':
      if (context?.kind !== 'mcap') throw new Error('Only recording view changes support undo.');
  }
}
