import {
    chat,
    chat_metadata,
    eventSource,
    event_types,
    getCurrentChatId,
    getRequestHeaders,
    getThumbnailUrl,
    main_api,
    saveChatDebounced,
    saveMetadata,
    saveSettingsDebounced,
} from '../../../../script.js';
import { isImageInliningSupported, oai_settings } from '../../../openai.js';
import { extension_settings } from '../../../extensions.js';
import { getMultimodalCaption } from '../../shared.js';
import { user_avatar, getCurrentConnectionObj, getOrCreatePersonaDescriptor, getUserAvatar, setPersonaDescription } from '../../../personas.js';
import { power_user } from '../../../power-user.js';
import { Popup, POPUP_TYPE, POPUP_RESULT } from '../../../popup.js';
import { download, getBase64Async, getFileExtension, getSanitizedFilename, saveBase64AsFile } from '../../../utils.js';
import { DragAndDropHandler } from '../../../dragdrop.js';
import { SlashCommandParser } from '../../../slash-commands/SlashCommandParser.js';
import { SlashCommand } from '../../../slash-commands/SlashCommand.js';
import { ARGUMENT_TYPE, SlashCommandArgument } from '../../../slash-commands/SlashCommandArgument.js';
import { SlashCommandEnumValue, enumTypes } from '../../../slash-commands/SlashCommandEnumValue.js';
import { t } from '../../../i18n.js';
import { Popper } from '../../../../lib.js';

const MODULE_NAME = 'personaGallery';
const FOLDER_PREFIX = 'persona-gallery';
const ALLOWED_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif', 'jfif'];

/** Where a chat's pinned image is recorded, alongside SillyTavern's own chat metadata. */
const CHAT_LOCK_KEY = 'personaGalleryImage';

/** Where a message records the gallery image its persona had when it was sent, in its `extra`. */
const MESSAGE_IMAGE_KEY = 'personaGalleryImage';

const defaultSettings = {
    /** Copy the persona's existing avatar into the gallery the first time it is opened. */
    autoImportCurrent: true,
    /** Ask before deleting an image from a gallery. */
    confirmDelete: true,
    /** Sort order for the folder listing. */
    sortOrder: 'asc',
    /** Whether gallery images are sent to the model: 'off', 'active' or 'all'. */
    injectMode: 'off',
    /** How many images to send when the whole gallery is sent. */
    injectMax: 4,
    /** Longest edge, in pixels, of an image before it is sent. */
    injectMaxEdge: 1024,
    /** Send a cached text description of each image instead of the image itself. */
    injectAsDescription: false,
    /** What the vision model is asked when it describes an image. */
    describePrompt: '',
    /** Each message you send keeps showing the image your persona had at the time. */
    messageImages: true,
    /** Show the gallery as small tiles, so more of a large gallery fits on screen. */
    compactGrid: false,
};

/** Used when the description prompt setting is left empty. */
const DEFAULT_DESCRIBE_PROMPT = 'Describe the person in this image for a novelist who cannot see it. Cover physical build, face, hair, eye colour, skin, clothing, and anything they are holding or wearing that stands out. Plain prose, 80-150 words. No names, no guesses about personality or mood, no description of art style, no preamble.';

/** Popup result for the re-describe button in the description editor. */
const RESULT_REDESCRIBE = 1001;

/** Popup result for the button that lets a message follow the persona's current image again. */
const RESULT_CLEAR_MESSAGE_IMAGE = 1002;

/** Macro that puts descriptions where the user writes it, rather than on the last user message. */
const LOOK_MACRO = 'galleryLook';

/** Folder prefix for the small copies the gallery and menus show instead of the full files. */
const THUMB_FOLDER_PREFIX = 'pg-thumbs';

/** Longest edge of a thumbnail, in pixels. Tiles are at most a couple of hundred pixels wide. */
const THUMB_EDGE = 600;

/** Group value for images that are in no group. */
const UNGROUPED = '';

/** Sanitized folder names, keyed by avatar id, so we don't re-ask the server on every render. */
const folderNameCache = new Map();

/**
 * Folder listings by avatar id, so sending images does not cost a request per generation.
 * Anything that changes a folder from inside the extension forgets its entry; opening the
 * gallery reads fresh so files dropped into the folder by hand are picked up.
 * @type {Map<string, { files: string[], folder: string, thumbFolder: string, thumbs: Set<string> }>}
 */
const galleryListings = new Map();

/** Gallery paths whose thumbnail is being made right now, so two renders do not both make it. */
const thumbsInFlight = new Set();

/** Gallery paths whose thumbnail could not be made or found again, so they are not retried all session. */
const thumbFailures = new Set();

/** The gallery popup that is currently open, so slash commands can refresh it. */
let activeGallery = null;

/** Set for the click that ends a tile drag, which must not also apply the image. */
let tileDragged = false;

/** Set while an avatar is being written, so overlapping switches cannot interleave. */
let applyInFlight = false;

/** The chat bar image menu while it is open, or null. */
let switcherPopper = null;

/** Set while the chat bar menu is reading the gallery, so a double click opens one menu. */
let switcherOpening = false;

/** Avatars switched during this page load, each with a version stamped onto its URLs. */
const avatarVersions = new Map();

/** Whether any message in the open chat records an image, so its avatar needs swapping. */
let messageImagesInChat = false;

/** Recorded message images that failed to load, by path, so they are not tried again. */
const brokenMessageImages = new Set();

/** Downscaled data URLs, keyed by gallery path. Gallery files never change in place. */
const encodedImages = new Map();

/** Whether the missing-vision-support warning has already been logged this session. */
let warnedAboutVision = false;

/**
 * Descriptions being written right now, keyed by gallery path. A send and an immediate
 * swipe both ask for the same image; the second waits on the first instead of paying twice.
 * @type {Map<string, Promise<string>>}
 */
const describesInFlight = new Map();

/** Whether a failed description has already been reported during a generation this session. */
let warnedAboutDescriptions = false;

/**
 * Type of the generation SillyTavern is currently building, or null between them.
 * Quiet generations are background calls made by other extensions: summarisers,
 * expression classifiers, captioners. They should not be paying for reference images.
 */
let currentGenerationType = null;

/**
 * What the look macro last rendered, or null. The prompt hook looks for this text in the
 * finished prompt: the macro can render inside a disabled prompt and never be sent, so
 * having run proves nothing.
 */
let renderedLook = null;

/**
 * @typedef {object} GalleryImage
 * @property {string} file File name inside the gallery folder.
 * @property {string} url Path relative to the user data root.
 * @property {string} label Human-readable label, or an empty string.
 * @property {string} [thumb] Path of a small copy to display, or the image itself when there is none yet.
 * @property {string} [group] Name of the group the image is in, or an empty string.
 * @property {boolean} [favorite] Whether the image is starred for the chat bar menu.
 */

/**
 * @typedef {object} ImageDescription
 * @property {string} text What is sent in place of the image.
 * @property {string} model The captioning API and model that wrote it, as `api/model`, or empty
 * when the user wrote it.
 * @property {number} at When it was written or last edited, in milliseconds.
 * @property {boolean} [edited] Set once the text has been corrected by hand.
 */

/* -------------------------------------------------------------------------- */
/*                                  Settings                                  */
/* -------------------------------------------------------------------------- */

function getSettings() {
    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = structuredClone(defaultSettings);
    }

    const settings = extension_settings[MODULE_NAME];

    for (const [key, value] of Object.entries(defaultSettings)) {
        if (settings[key] === undefined) {
            settings[key] = value;
        }
    }

    if (!settings.meta || typeof settings.meta !== 'object') {
        settings.meta = {};
    }

    return settings;
}

/**
 * Per-persona metadata: which image is active and what each one is called.
 * @param {string} avatarId
 */
function getMeta(avatarId) {
    const settings = getSettings();

    if (!settings.meta[avatarId]) {
        settings.meta[avatarId] = { active: null, labels: {}, locks: {}, descriptions: {}, fallback: null, imported: false };
    }

    const meta = settings.meta[avatarId];

    if (!meta.labels || typeof meta.labels !== 'object') {
        meta.labels = {};
    }

    if (!meta.locks || typeof meta.locks !== 'object') {
        meta.locks = {};
    }

    if (!meta.descriptions || typeof meta.descriptions !== 'object') {
        meta.descriptions = {};
    }

    // Starred images, the ones the chat bar menu shows.
    if (!Array.isArray(meta.favorites)) {
        meta.favorites = [];
    }

    // Group names in display order, which image is in which, and which are folded shut.
    if (!Array.isArray(meta.groups)) {
        meta.groups = [];
    }

    if (!meta.groupOf || typeof meta.groupOf !== 'object') {
        meta.groupOf = {};
    }

    if (!Array.isArray(meta.collapsed)) {
        meta.collapsed = [];
    }

    return meta;
}

/* -------------------------------------------------------------------------- */
/*                             Server operations                              */
/* -------------------------------------------------------------------------- */

/**
 * Name of the image folder that holds this persona's gallery.
 * @param {string} avatarId
 */
function rawFolderName(avatarId) {
    return `${FOLDER_PREFIX}-${avatarId}`;
}

/**
 * The folder name as the server stores it, needed to build image URLs.
 * @param {string} avatarId
 * @returns {Promise<string>}
 */
async function resolveFolderName(avatarId, raw = rawFolderName(avatarId)) {

    if (folderNameCache.has(raw)) {
        return folderNameCache.get(raw);
    }

    const sanitized = await getSanitizedFilename(raw);
    folderNameCache.set(raw, sanitized);
    return sanitized;
}

/**
 * Reads the gallery folder for a persona.
 * @param {string} avatarId
 * @param {object} [options]
 * @param {boolean} [options.fresh=false] Ask the server even if a listing is cached.
 * @returns {Promise<GalleryImage[]|null>} The images, or null if the folder could not be read.
 */
async function listGallery(avatarId, { fresh = false } = {}) {
    if (!avatarId) {
        return null;
    }

    const meta = getMeta(avatarId);
    let listing = fresh ? null : galleryListings.get(avatarId);

    if (!listing) {
        const response = await fetch('/api/images/list', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({
                folder: rawFolderName(avatarId),
                sortField: 'date',
                sortOrder: getSettings().sortOrder,
            }),
        });

        if (!response.ok) {
            console.error('[Persona Gallery] Failed to list gallery images', response.status);
            return null;
        }

        const files = await response.json();
        const folder = await resolveFolderName(avatarId);
        const thumbFolder = await resolveFolderName(avatarId, rawThumbFolderName(avatarId));
        const thumbs = new Set(await listThumbs(avatarId));

        // Files can be removed from the folder by hand, so drop labels, descriptions and
        // order entries that no longer point anywhere.
        const orphanLabels = Object.keys(meta.labels).filter(file => !files.includes(file));
        const orphanDescriptions = Object.keys(meta.descriptions).filter(file => !files.includes(file));
        const orphanOrder = Array.isArray(meta.order) && meta.order.some(file => !files.includes(file));
        const orphanGroups = Object.keys(meta.groupOf).filter(file => !files.includes(file));
        const orphanFavorites = meta.favorites.some(file => !files.includes(file));

        if (orphanLabels.length || orphanDescriptions.length || orphanOrder || orphanGroups.length || orphanFavorites) {
            orphanLabels.forEach(file => delete meta.labels[file]);
            orphanDescriptions.forEach(file => delete meta.descriptions[file]);
            orphanGroups.forEach(file => delete meta.groupOf[file]);

            if (orphanFavorites) {
                meta.favorites = meta.favorites.filter(file => files.includes(file));
            }

            if (orphanOrder) {
                meta.order = meta.order.filter(file => files.includes(file));
            }

            saveSettingsDebounced();
        }

        listing = {
            files: files.filter(file => ALLOWED_EXTENSIONS.includes(String(file).split('.').pop().toLowerCase())),
            folder,
            thumbFolder,
            thumbs,
        };

        // Thumbnails whose image was removed from the folder by hand have nothing to show.
        const wanted = new Set(listing.files.flatMap(file => thumbNames(file)));

        for (const thumb of thumbs) {
            if (!wanted.has(thumb)) {
                thumbs.delete(thumb);
                deleteFile(`user/images/${thumbFolder}/${thumb}`);
            }
        }

        galleryListings.set(avatarId, listing);
    }

    return imagesFromListing(listing, meta);
}

/**
 * The gallery as last listed, without asking the server, for code that cannot wait.
 * @param {string} avatarId
 * @returns {GalleryImage[]|null} The images, or null if the folder has not been listed yet.
 */
function getCachedGallery(avatarId) {
    const listing = galleryListings.get(avatarId);
    return listing ? imagesFromListing(listing, getMeta(avatarId)) : null;
}

/**
 * @param {{ files: string[], folder: string, thumbFolder: string, thumbs: Set<string> }} listing
 * @param {object} meta The persona's gallery record.
 * @returns {GalleryImage[]}
 */
function imagesFromListing(listing, meta) {
    // Labels, groups and the order are read live so a change shows without another request.
    const ordered = orderFiles(listing.files, meta.order);
    const rank = new Map(meta.groups.map((name, index) => [name, index]));
    const rankOf = file => rank.get(groupOfFile(meta, file)) ?? meta.groups.length;

    // Groups sit together, in group order, with ungrouped images last, so the numbers on
    // the tiles, the chat bar menu and cycling all follow what the gallery shows. The sort
    // is stable, so inside a group the dragged or date order stands.
    if (meta.groups.length) {
        ordered.sort((a, b) => rankOf(a) - rankOf(b));
    }

    return ordered.map(file => {
        const url = `user/images/${listing.folder}/${file}`;
        const thumb = thumbNames(file).find(name => listing.thumbs.has(name));

        return {
            file: file,
            url: url,
            label: meta.labels[file] || '',
            thumb: thumb ? `user/images/${listing.thumbFolder}/${thumb}` : url,
            group: groupOfFile(meta, file),
            favorite: meta.favorites.includes(file),
        };
    });
}

/**
 * The group an image is in, ignoring a group name that no longer exists.
 * @param {object} meta The persona's gallery record.
 * @param {string} file
 * @returns {string} The group name, or an empty string.
 */
function groupOfFile(meta, file) {
    const group = meta.groupOf[file];
    return typeof group === 'string' && meta.groups.includes(group) ? group : UNGROUPED;
}

/* -------------------------------------------------------------------------- */
/*                                 Thumbnails                                 */
/* -------------------------------------------------------------------------- */

/**
 * Name of the folder that holds a persona's thumbnails. It is separate from the gallery
 * folder so thumbnails are never listed as gallery images.
 * @param {string} avatarId
 */
function rawThumbFolderName(avatarId) {
    return `${THUMB_FOLDER_PREFIX}-${avatarId}`;
}

/**
 * Stem a thumbnail is saved under. SillyTavern's upload helper turns dots into
 * underscores, so the name is built the same way and can be found again in a listing.
 * @param {string} file Gallery file name.
 */
function thumbStem(file) {
    return String(file).replace(/\./g, '_');
}

/**
 * The names a gallery file's thumbnail can have: WebP where the browser can write it, JPEG otherwise.
 * @param {string} file Gallery file name.
 */
function thumbNames(file) {
    return [`${thumbStem(file)}.webp`, `${thumbStem(file)}.jpg`];
}

/**
 * @param {string} avatarId
 * @returns {Promise<string[]>} Thumbnail file names, or none if the folder could not be read.
 */
async function listThumbs(avatarId) {
    try {
        const response = await fetch('/api/images/list', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ folder: rawThumbFolderName(avatarId), sortField: 'name', sortOrder: 'asc' }),
        });

        return response.ok ? await response.json() : [];
    } catch {
        return [];
    }
}

/**
 * Deletes a file under the user's images folder, quietly: used for thumbnails, which
 * can always be made again.
 * @param {string} path Path relative to the user data root.
 */
async function deleteFile(path) {
    try {
        await fetch('/api/images/delete', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ path }),
        });
    } catch (error) {
        console.debug('[Persona Gallery] Could not delete', path, error);
    }
}

/**
 * Draws a small copy of an image.
 * @param {string} src A URL the page can load: a gallery path or an object URL.
 * @returns {Promise<{ base64: string, extension: string }>}
 */
async function drawThumb(src) {
    const image = new Image();
    image.decoding = 'async';
    image.src = src;
    await image.decode();

    const scale = Math.min(1, THUMB_EDGE / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);

    // Browsers that cannot write WebP hand back a PNG instead, which would be no saving.
    let dataUrl = canvas.toDataURL('image/webp', 0.82);
    let extension = 'webp';

    if (!dataUrl.startsWith('data:image/webp')) {
        dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        extension = 'jpg';
    }

    return { base64: dataUrl.slice(dataUrl.indexOf(',') + 1), extension };
}

/**
 * Makes and saves the thumbnail for one gallery file.
 * @param {string} avatarId
 * @param {string} file Gallery file name.
 * @param {string} src A URL the page can load the full image from.
 * @returns {Promise<boolean>} Whether a thumbnail is now stored under the expected name.
 */
async function saveThumb(avatarId, file, src) {
    const key = `${avatarId}/${file}`;

    if (thumbsInFlight.has(key) || thumbFailures.has(key)) {
        return false;
    }

    thumbsInFlight.add(key);

    try {
        const { base64, extension } = await drawThumb(src);
        const path = await saveBase64AsFile(base64, rawThumbFolderName(avatarId), thumbStem(file), extension);
        const savedName = String(path).split('/').pop();

        // A name the server changed would never be found again, so it would be remade on every open.
        if (!thumbNames(file).includes(savedName)) {
            thumbFailures.add(key);
            return false;
        }

        galleryListings.get(avatarId)?.thumbs.add(savedName);
        return true;
    } catch (error) {
        console.debug('[Persona Gallery] Could not make a thumbnail for', file, error);
        thumbFailures.add(key);
        return false;
    } finally {
        thumbsInFlight.delete(key);
    }
}

/**
 * Makes the thumbnails a gallery is still missing, in the background. Images already on
 * screen keep showing the full file; the small copies are there from the next time on.
 * @param {string} avatarId
 * @param {GalleryImage[]} images
 */
function ensureThumbs(avatarId, images) {
    const missing = images.filter(image => image.thumb === image.url && !thumbFailures.has(`${avatarId}/${image.file}`));

    if (missing.length) {
        runLimited(missing, 2, image => saveThumb(avatarId, image.file, image.url));
    }
}

/* -------------------------------------------------------------------------- */
/*                            Favourites and groups                           */
/* -------------------------------------------------------------------------- */

/**
 * Stars or unstars an image. Starred images are the ones the chat bar menu shows.
 * @param {string} avatarId
 * @param {string} file
 */
function toggleFavorite(avatarId, file) {
    const meta = getMeta(avatarId);

    meta.favorites = meta.favorites.includes(file)
        ? meta.favorites.filter(item => item !== file)
        : [...meta.favorites, file];

    saveSettingsDebounced();
}

/**
 * Puts an image in a group, or in none.
 * @param {string} avatarId
 * @param {string} file
 * @param {string} group A group name, or an empty string for no group.
 */
function setImageGroup(avatarId, file, group) {
    const meta = getMeta(avatarId);

    if (group && meta.groups.includes(group)) {
        meta.groupOf[file] = group;
    } else {
        delete meta.groupOf[file];
    }

    saveSettingsDebounced();
}

/**
 * Finds a group by name without minding case, so "Casual" and "casual" stay one group.
 * @param {object} meta The persona's gallery record.
 * @param {string} name
 * @returns {string|null} The group's stored name.
 */
function findGroup(meta, name) {
    const lower = String(name).trim().toLowerCase();
    return meta.groups.find(group => group.toLowerCase() === lower) ?? null;
}

/**
 * Asks for a name and adds a group.
 * @param {string} avatarId
 * @returns {Promise<string|null>} The group's name, or null if none was made.
 */
async function createGroup(avatarId) {
    const value = await Popup.show.input(t`New group`, t`A name for the group, such as Casual or Combat.`);
    const name = String(value ?? '').trim().slice(0, 40);

    if (!name) {
        return null;
    }

    const meta = getMeta(avatarId);
    const existing = findGroup(meta, name);

    if (existing) {
        return existing;
    }

    meta.groups.push(name);
    saveSettingsDebounced();
    return name;
}

/**
 * Asks for a new name for a group and moves its images over.
 * @param {string} avatarId
 * @param {string} group
 * @returns {Promise<string|null>} The new name, or null if nothing changed.
 */
async function renameGroup(avatarId, group) {
    const value = await Popup.show.input(t`Rename group`, null, group);
    const name = String(value ?? '').trim().slice(0, 40);
    const meta = getMeta(avatarId);

    if (!name || name === group || !meta.groups.includes(group)) {
        return null;
    }

    const clash = findGroup(meta, name);

    if (clash && clash !== group) {
        toastr.warning(t`There is already a group called ${clash}.`);
        return null;
    }

    meta.groups = meta.groups.map(item => item === group ? name : item);
    meta.collapsed = meta.collapsed.map(item => item === group ? name : item);

    for (const [file, value] of Object.entries(meta.groupOf)) {
        if (value === group) {
            meta.groupOf[file] = name;
        }
    }

    saveSettingsDebounced();
    return name;
}

/**
 * Removes a group. Its images stay in the gallery, in no group.
 * @param {string} avatarId
 * @param {string} group
 */
function deleteGroup(avatarId, group) {
    const meta = getMeta(avatarId);

    meta.groups = meta.groups.filter(item => item !== group);
    meta.collapsed = meta.collapsed.filter(item => item !== group);

    for (const [file, value] of Object.entries(meta.groupOf)) {
        if (value === group) {
            delete meta.groupOf[file];
        }
    }

    saveSettingsDebounced();
}

/**
 * Moves a group one place earlier or later.
 * @param {string} avatarId
 * @param {string} group
 * @param {number} delta -1 or +1.
 */
function moveGroup(avatarId, group, delta) {
    const meta = getMeta(avatarId);
    const from = meta.groups.indexOf(group);
    const to = from + delta;

    if (from === -1 || to < 0 || to >= meta.groups.length) {
        return;
    }

    meta.groups.splice(to, 0, meta.groups.splice(from, 1)[0]);
    saveSettingsDebounced();
}

/**
 * Works out the whole gallery's order after some of it was rearranged on screen. A
 * filtered or folded gallery only shows part of the list, so the images that were on
 * screen take each other's places and the rest stay where they were.
 * @param {string[]} full Every file, in the order before the change.
 * @param {string[]} visible The files that were on screen, in their new order.
 * @returns {string[]}
 */
function mergeOrder(full, visible) {
    const shown = new Set(visible);
    let next = 0;

    return full.map(file => shown.has(file) ? visible[next++] : file);
}

/**
 * Puts files in the persona's own order, once it has one from dragging. Files the order
 * does not mention yet are new, so they go where the date sort puts new files: last, or
 * first when the gallery is set to newest first.
 * @param {string[]} files In date order, as the server lists them.
 * @param {string[]|null|undefined} order
 * @returns {string[]}
 */
function orderFiles(files, order) {
    if (!Array.isArray(order) || !order.length) {
        return files;
    }

    const position = new Map(order.map((file, index) => [file, index]));
    const known = files.filter(file => position.has(file)).sort((a, b) => position.get(a) - position.get(b));
    const fresh = files.filter(file => !position.has(file));

    return getSettings().sortOrder === 'desc' ? [...fresh, ...known] : [...known, ...fresh];
}

/**
 * Saves image files into a persona's gallery folder.
 * @param {string} avatarId
 * @param {File[]} files
 * @returns {Promise<string[]>} File names of the images that were saved, in order.
 */
async function addImages(avatarId, files) {
    const folder = rawFolderName(avatarId);
    const saved = [];

    for (const file of files) {
        const extension = getFileExtension(file) || 'png';

        if (!ALLOWED_EXTENSIONS.includes(extension)) {
            toastr.warning(t`Skipped ${file.name}: unsupported image type.`);
            continue;
        }

        try {
            const dataUrl = await getBase64Async(file);
            const base64 = dataUrl.split(',')[1];

            // Keep the original name as the label, but make the stored file name collision-proof.
            const original = String(file.name).replace(/\.[^.]+$/, '').trim();
            const stem = original.replace(/[^\w\- ]+/g, '').slice(0, 40) || 'image';
            const unique = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
            const path = await saveBase64AsFile(base64, folder, `${stem}-${unique}`, extension);
            const savedName = String(path).split('/').pop();

            if (original) {
                getMeta(avatarId).labels[savedName] = original;
            }

            // The picture is already in memory, so its thumbnail costs no download.
            const objectUrl = URL.createObjectURL(file);
            await saveThumb(avatarId, savedName, objectUrl);
            URL.revokeObjectURL(objectUrl);

            saved.push(savedName);
        } catch (error) {
            console.error('[Persona Gallery] Failed to save image', file.name, error);
            toastr.error(t`Failed to save ${file.name}.`);
        }
    }

    if (saved.length) {
        galleryListings.delete(avatarId);
        saveSettingsDebounced();
    }

    return saved;
}

/**
 * Copies the persona's current avatar into its gallery, so switching away from it is reversible.
 * @param {string} avatarId
 */
async function importCurrentAvatar(avatarId) {
    try {
        const response = await fetch(getUserAvatar(avatarId));

        if (!response.ok) {
            return false;
        }

        const blob = await response.blob();
        const dataUrl = await getBase64Async(blob);
        const base64 = dataUrl.split(',')[1];
        const path = await saveBase64AsFile(base64, rawFolderName(avatarId), 'original', 'png');

        const meta = getMeta(avatarId);
        const file = String(path).split('/').pop();
        meta.active = file;
        meta.labels[file] = t`Original`;
        meta.imported = true;
        galleryListings.delete(avatarId);
        saveSettingsDebounced();
        return true;
    } catch (error) {
        console.error('[Persona Gallery] Failed to import the current avatar', error);
        return false;
    }
}

/**
 * Removes an image from a persona's gallery folder.
 * @param {string} avatarId
 * @param {GalleryImage} image
 */
async function deleteImage(avatarId, image) {
    const response = await fetch('/api/images/delete', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ path: image.url }),
    });

    if (!response.ok) {
        toastr.error(t`Failed to delete the image.`);
        return false;
    }

    if (image.thumb && image.thumb !== image.url) {
        deleteFile(image.thumb);
    }

    galleryListings.delete(avatarId);

    const meta = getMeta(avatarId);
    delete meta.labels[image.file];
    delete meta.descriptions[image.file];
    delete meta.groupOf[image.file];
    meta.favorites = meta.favorites.filter(file => file !== image.file);

    if (Array.isArray(meta.order)) {
        meta.order = meta.order.filter(file => file !== image.file);
    }

    if (meta.active === image.file) {
        meta.active = null;
    }

    // Leave no pin pointing at a file that is gone.
    if (meta.fallback === image.file) {
        meta.fallback = null;
    }

    Object.keys(meta.locks)
        .filter(key => meta.locks[key] === image.file)
        .forEach(key => delete meta.locks[key]);

    saveSettingsDebounced();

    // An image whose text was standing in for the persona description takes it with it.
    syncPersonaDescription(avatarId, { announce: true });
    return true;
}

/**
 * Writes a gallery image over the persona's avatar file, leaving the persona record untouched.
 * @param {string} avatarId
 * @param {GalleryImage} image
 */
async function applyImage(avatarId, image) {
    if (applyInFlight) {
        console.debug('[Persona Gallery] Ignoring a switch while another one is still running.');
        return false;
    }

    applyInFlight = true;

    try {
        const source = await fetch(image.url, { cache: 'no-cache' });

        if (!source.ok) {
            throw new Error(`Could not read ${image.url}`);
        }

        const blob = await source.blob();
        const file = new File([blob], 'avatar.png', { type: blob.type || 'image/png' });

        const formData = new FormData();
        formData.append('avatar', file);
        formData.append('overwrite_name', avatarId);

        const response = await fetch('/api/avatars/upload', {
            method: 'POST',
            headers: getRequestHeaders({ omitContentType: true }),
            cache: 'no-cache',
            body: formData,
        });

        if (!response.ok) {
            throw new Error(`Upload failed: ${response.statusText}`);
        }

        const meta = getMeta(avatarId);
        meta.active = image.file;
        saveSettingsDebounced();
        syncPersonaDescription(avatarId, { announce: true });

        await refreshAvatarDisplays(avatarId);

        if (activeGallery?.avatarId === avatarId) {
            await renderGallery(activeGallery.container, avatarId);
        }

        return true;
    } catch (error) {
        console.error('[Persona Gallery] Failed to apply the image', error);
        toastr.error(t`Failed to set the persona image.`);
        return false;
    } finally {
        applyInFlight = false;
    }
}

/**
 * The avatar file changed on disk but its URL did not, so every cached copy has to be replaced.
 * @param {string} avatarId
 */
async function refreshAvatarDisplays(avatarId) {
    // Revalidate the cache entries so a later page load gets the new file.
    await Promise.allSettled([
        fetch(getUserAvatar(avatarId), { cache: 'reload' }),
        fetch(getThumbnailUrl('persona', avatarId), { cache: 'reload' }),
    ]);

    // Browsers keep the decoded image for a URL for as long as the page is open, so an
    // unchanged URL keeps showing the old picture. Give this avatar a new version and
    // stamp it onto everything already on screen; the observer handles later renders.
    avatarVersions.set(avatarId, Date.now());
    freshenTree(document.body);
}

/**
 * Works out whether a URL points at a persona avatar or its thumbnail.
 * @param {string} raw URL as written in an attribute or a CSS url()
 * @returns {{ avatarId: string, url: URL }|null}
 */
function parsePersonaAvatarUrl(raw) {
    if (!raw || raw.startsWith('data:') || raw.startsWith('blob:')) {
        return null;
    }

    let url;

    try {
        url = new URL(raw, window.location.href);
    } catch {
        return null;
    }

    if (url.origin !== window.location.origin) {
        return null;
    }

    if (url.pathname.endsWith('/thumbnail') && url.searchParams.get('type') === 'persona') {
        const avatarId = url.searchParams.get('file');
        return avatarId ? { avatarId, url } : null;
    }

    // A malformed percent sequence in any same-origin image path, which a broken image
    // link in a chat message can produce, would throw here and abort the observer batch.
    let path;

    try {
        path = decodeURIComponent(url.pathname);
    } catch {
        return null;
    }

    const marker = '/User Avatars/';
    const index = path.indexOf(marker);

    return index === -1 ? null : { avatarId: path.slice(index + marker.length), url };
}

/**
 * Returns the URL carrying the avatar's current version, or null if it needs no change.
 * @param {string} raw
 */
function versionedAvatarUrl(raw) {
    const parsed = parsePersonaAvatarUrl(raw);

    if (!parsed || !avatarVersions.has(parsed.avatarId)) {
        return null;
    }

    const version = String(avatarVersions.get(parsed.avatarId));

    if (parsed.url.searchParams.get('pg') === version) {
        return null;
    }

    // The version goes first, not last. SillyTavern's avatar zoom reads the persona file
    // name as whatever follows the final '=' in the thumbnail URL, so anything appended
    // after 'file' makes it fail to recognise the persona and show the thumbnail instead
    // of the full-size image. The other parameters keep their original encoding.
    const rest = parsed.url.search.replace(/^\?/, '').split('&').filter(part => part && !part.startsWith('pg='));
    parsed.url.search = [`pg=${version}`, ...rest].join('&');

    // Keep the URL relative to the site, the way SillyTavern and themes write it.
    return `${parsed.url.pathname}${parsed.url.search}${parsed.url.hash}`;
}

/**
 * A URL's path, decoded, for comparing URLs written in different ways.
 * @param {string} raw
 * @returns {string|null}
 */
function urlPath(raw) {
    try {
        return decodeURIComponent(new URL(raw, window.location.href).pathname);
    } catch {
        return null;
    }
}

/**
 * Whether a URL points at an image inside a persona gallery folder.
 * @param {string} raw
 */
function isGalleryUrl(raw) {
    return !!urlPath(raw)?.includes(`/user/images/${FOLDER_PREFIX}-`);
}

/**
 * The chat message a persona avatar on screen belongs to, or null for anything that is
 * not the avatar of a message you sent.
 * @param {Element} element
 */
function chatMessageFor(element) {
    const mes = element.closest?.('.mes[is_user="true"]');

    if (!mes || element.closest('.mes_text, .mes_reasoning')) {
        return null;
    }

    const id = Number(mes.getAttribute('mesid'));
    return Number.isInteger(id) ? chat[id] ?? null : null;
}

/**
 * What an avatar URL on screen should be, or null if it needs no change: the image its
 * message recorded, or else the avatar's current version.
 * @param {string} raw
 * @param {Element} element
 */
function displayAvatarUrl(raw, element) {
    const message = chatMessageFor(element);
    const gallery = message && isGalleryUrl(raw);

    if (message && (gallery || parsePersonaAvatarUrl(raw))) {
        const record = getMessageImage(message);

        if (record) {
            // Always from the site root. Themes such as Moonlit Echoes copy the URL into a
            // CSS variable, and a relative URL there resolves against the theme's own
            // stylesheet folder instead of the page, so the background never loads.
            // Records written by 1.8.0 are relative, hence the fix-up here.
            const url = record.url.startsWith('/') ? record.url : `/${record.url}`;
            return urlPath(raw) === urlPath(url) ? null : url;
        }

        // The record was cleared, failed to load or no longer applies: back to the avatar.
        if (gallery) {
            const avatar = message.force_avatar || getThumbnailUrl('persona', user_avatar);
            return versionedAvatarUrl(avatar) ?? avatar;
        }
    }

    return versionedAvatarUrl(raw);
}

/**
 * Updates one element: an image source, and any avatar URLs held in inline styles.
 * Themes such as Moonlit Echoes paint avatars as CSS backgrounds from custom
 * properties, which an image-only refresh never reaches.
 * @param {Element} element
 */
function freshenElement(element) {
    if (element instanceof HTMLImageElement) {
        const next = displayAvatarUrl(element.getAttribute('src') || '', element);

        if (next) {
            element.setAttribute('src', next);
        }
    }

    if (!(element instanceof HTMLElement) || !element.getAttribute('style')?.includes('url(')) {
        return;
    }

    const style = element.style;

    for (let index = 0; index < style.length; index++) {
        const property = style[index];
        const value = style.getPropertyValue(property);

        if (!value.includes('url(')) {
            continue;
        }

        const updated = value.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/g, (match, quote, inner) => {
            const next = displayAvatarUrl(inner, element);
            return next ? `url(${quote}${next}${quote})` : match;
        });

        if (updated !== value) {
            style.setProperty(property, updated, style.getPropertyPriority(property));
        }
    }
}

/**
 * Updates an element and everything inside it.
 * @param {Element} root
 */
function freshenTree(root) {
    if (!needsAvatarWork() || !root) {
        return;
    }

    freshenElement(root);
    root.querySelectorAll('img, [style*="url("]').forEach(freshenElement);
}

/**
 * Catches avatars rendered or rewritten after a switch: new messages, re-rendered
 * chats, the persona list, and themes that normalise avatar URLs back to plain form.
 */
function watchAvatarRenders() {
    // Persona avatars appear outside the chat too: the persona panel, the zoomed avatar
    // popup, Quick Persona's button in the send form. So the whole document is watched,
    // and instead the busiest subtrees are skipped: message bodies, which stream text
    // several times a second and never hold a persona avatar.
    const insideMessageBody = node => node instanceof Element && !!node.closest('.mes_text, .mes_reasoning');

    const observer = new MutationObserver(mutations => {
        if (!needsAvatarWork()) {
            return;
        }

        for (const mutation of mutations) {
            if (mutation.type === 'attributes') {
                if (!insideMessageBody(mutation.target)) {
                    freshenElement(/** @type {Element} */ (mutation.target));
                }

                continue;
            }

            mutation.addedNodes.forEach(node => {
                if (node instanceof Element && !insideMessageBody(node)) {
                    freshenTree(node);
                }
            });
        }
    });

    observer.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['src', 'style'],
    });

    // A recorded image deleted from the gallery would leave a broken avatar, so the
    // message falls back to the persona's avatar instead. Error events do not bubble, so
    // this listens while the event travels down, and stops it there: SillyTavern's own
    // handler on the image would otherwise swap it for a missing-avatar icon for good.
    document.addEventListener('error', event => {
        const img = event.target;

        if (!(img instanceof HTMLImageElement) || !isGalleryUrl(img.getAttribute('src') || '') || !chatMessageFor(img)) {
            return;
        }

        event.stopPropagation();
        brokenMessageImages.add(urlPath(img.getAttribute('src')));
        freshenElement(img);
    }, true);
}

/** Whether anything on screen may need its avatar URL rewritten. */
function needsAvatarWork() {
    return avatarVersions.size > 0 || messageImagesInChat;
}

/* -------------------------------------------------------------------------- */
/*                               Message images                               */
/* -------------------------------------------------------------------------- */

/**
 * The persona a message was sent as, from the avatar SillyTavern locked onto it. Older
 * messages carry no lock and show whichever persona is selected, so they count as that.
 * @param {object} message
 * @returns {string|null}
 */
function messagePersona(message) {
    if (!message?.force_avatar) {
        return user_avatar || null;
    }

    return parsePersonaAvatarUrl(message.force_avatar)?.avatarId ?? null;
}

/**
 * The gallery image a message keeps showing, or null when it follows the persona's
 * current avatar: none recorded, the setting is off, the message now belongs to another
 * persona, or the file failed to load.
 * @param {object} message
 * @returns {{ avatar: string, file: string, url: string }|null}
 */
function getMessageImage(message) {
    const record = message?.extra?.[MESSAGE_IMAGE_KEY];

    if (!getSettings().messageImages || !record?.url || brokenMessageImages.has(urlPath(record.url))) {
        return null;
    }

    return record.avatar === messagePersona(message) ? record : null;
}

/**
 * Records a gallery image on a message, so it keeps showing that image.
 * @param {object} message
 * @param {string} avatarId
 * @param {string} file
 */
async function setMessageImage(message, avatarId, file) {
    const folder = await resolveFolderName(avatarId);
    message.extra ??= {};
    message.extra[MESSAGE_IMAGE_KEY] = { avatar: avatarId, file, url: `/user/images/${folder}/${file}` };
    messageImagesInChat = true;
}

/**
 * Records the applied gallery image on a message as it is sent, so switching later does
 * not change the picture beside it.
 * @param {number} messageId
 */
async function onMessageSent(messageId) {
    const message = chat[messageId];

    if (!getSettings().messageImages || !message?.is_user || message.extra?.[MESSAGE_IMAGE_KEY]) {
        return;
    }

    const avatarId = messagePersona(message);
    const active = avatarId ? getSettings().meta[avatarId]?.active : null;

    // Nothing applied from the gallery yet, so the avatar is not one of its images.
    if (!active) {
        return;
    }

    await setMessageImage(message, avatarId, active);

    // SillyTavern saved the chat just before announcing the message.
    saveChatDebounced();
}

/**
 * Repaints the avatars of the given messages, if they are on screen.
 * @param {number[]} messageIds
 */
function repaintMessages(messageIds) {
    for (const id of messageIds) {
        repaintMessageElement(document.querySelector(`#chat .mes[mesid="${id}"]`));
    }
}

/**
 * Repaints one message's avatar. Unlike freshenTree this always runs, since a message
 * that has just stopped keeping an image has to go back to the avatar.
 * @param {Element|null} element
 */
function repaintMessageElement(element) {
    if (element) {
        freshenElement(element);
        element.querySelectorAll('img, [style*="url("]').forEach(freshenElement);
    }
}

/** Checks the newly opened chat for recorded images and shows them. */
function onChatChangedForMessageImages() {
    messageImagesInChat = chat.some(message => message?.extra?.[MESSAGE_IMAGE_KEY]);
    freshenTree(document.getElementById('chat'));
}

/**
 * Adds a button to the message actions menu for choosing which gallery image a message
 * shows. SillyTavern copies each new message from this template.
 */
function addMessageButton() {
    const button = document.createElement('div');
    button.className = 'mes_button pg_mes_image fa-solid fa-images';
    button.title = t`Persona image for this message`;

    // The template, and any messages already on screen before the extension loaded.
    document.querySelectorAll('#message_template .mes .extraMesButtons, #chat .mes .extraMesButtons').forEach(menu => {
        if (!menu.querySelector('.pg_mes_image')) {
            menu.prepend(button.cloneNode(true));
        }
    });

    $(document).on('click', '.pg_mes_image', async function () {
        const id = Number($(this).closest('.mes').attr('mesid'));

        if (Number.isInteger(id) && chat[id]?.is_user) {
            await openMessageImagePicker(id);
        }
    });
}

/**
 * Lets the user pick which gallery image a message shows, and optionally the same for
 * the messages before it that have none, which is how a chat sent before this feature
 * gets its pictures back.
 * @param {number} messageId
 */
async function openMessageImagePicker(messageId) {
    const message = chat[messageId];
    const avatarId = messagePersona(message);

    if (!avatarId) {
        toastr.warning(t`This message was not sent as one of your personas.`);
        return;
    }

    const images = await listGallery(avatarId);

    if (!images) {
        toastr.error(t`Could not read this persona's gallery.`);
        return;
    }

    if (!images.length) {
        toastr.info(t`${personaName(avatarId)} has no gallery images yet.`);
        return;
    }

    const current = getMessageImage(message)?.file ?? null;
    let chosen = null;

    // Built from nodes, not markup: labels are user text and must not be parsed as HTML.
    const content = document.createElement('div');
    content.classList.add('pg-message-picker');

    const heading = document.createElement('h3');
    heading.textContent = t`Image for this message`;

    const hint = document.createElement('small');
    hint.classList.add('opacity50p');
    hint.textContent = current
        ? t`This message keeps the outlined image. Pick another, or let it follow ${personaName(avatarId)}'s current image.`
        : t`This message follows ${personaName(avatarId)}'s current image. Pick the one it should keep.`;

    const grid = document.createElement('div');
    grid.classList.add('pg-picker-grid');

    const backfillLabel = document.createElement('label');
    backfillLabel.classList.add('checkbox_label');
    const backfill = document.createElement('input');
    backfill.type = 'checkbox';
    const backfillText = document.createElement('span');
    backfillText.textContent = t`Also use it for the earlier messages with no image set, back to the last one that has one`;
    backfillLabel.append(backfill, backfillText);

    const popup = new Popup(content, POPUP_TYPE.TEXT, '', {
        wide: true,
        okButton: false,
        cancelButton: t`Cancel`,
        customButtons: current ? [{ text: t`Follow the current image`, icon: 'fa-rotate-left', result: RESULT_CLEAR_MESSAGE_IMAGE }] : [],
    });

    for (const image of images) {
        const name = image.label || image.file;
        const item = document.createElement('div');
        item.className = 'pg-picker-item interactable';
        item.tabIndex = 0;
        item.title = name;
        item.setAttribute('role', 'button');
        item.setAttribute('aria-label', t`Use ${name} for this message`);
        item.classList.toggle('pg-picker-current', image.file === current);

        const img = document.createElement('img');
        img.src = image.thumb || image.url;
        img.loading = 'lazy';
        img.alt = name;

        const caption = document.createElement('div');
        caption.classList.add('pg-picker-label');
        caption.textContent = name;

        item.append(img, caption);
        item.addEventListener('click', () => {
            chosen = image;
            popup.complete(POPUP_RESULT.AFFIRMATIVE);
        });
        grid.appendChild(item);
    }

    content.append(heading, hint, grid, backfillLabel);
    await popup.show();

    // The chat may have changed while the picker was open; the id would point elsewhere.
    if (chat[messageId] !== message) {
        return;
    }

    if (popup.result === RESULT_CLEAR_MESSAGE_IMAGE) {
        delete message.extra[MESSAGE_IMAGE_KEY];
        repaintMessages([messageId]);
        saveChatDebounced();
        return;
    }

    if (popup.result !== POPUP_RESULT.AFFIRMATIVE || !chosen) {
        return;
    }

    const changed = [messageId];

    if (backfill.checked) {
        for (let id = messageId - 1; id >= 0; id--) {
            const earlier = chat[id];

            if (!earlier?.is_user || messagePersona(earlier) !== avatarId) {
                continue;
            }

            if (earlier.extra?.[MESSAGE_IMAGE_KEY]) {
                break;
            }

            changed.push(id);
        }
    }

    for (const id of changed) {
        await setMessageImage(chat[id], avatarId, chosen.file);
    }

    repaintMessages(changed);
    saveChatDebounced();

    if (changed.length > 1) {
        toastr.success(t`${chosen.label || chosen.file} is now shown on ${changed.length} messages.`);
    }
}

/* -------------------------------------------------------------------------- */
/*                                 Switching                                  */
/* -------------------------------------------------------------------------- */

/**
 * Moves to another image in the persona's gallery.
 * @param {string} avatarId
 * @param {number} delta +1 for the next image, -1 for the previous one.
 */
async function cycleImage(avatarId, delta) {
    const images = await listGallery(avatarId);

    if (!images) {
        toastr.error(t`Could not read this persona's gallery.`);
        return null;
    }

    if (images.length < 2) {
        toastr.info(t`This persona needs at least two gallery images to cycle.`);
        return null;
    }

    const meta = getMeta(avatarId);
    const current = images.findIndex(image => image.file === meta.active);
    const start = current === -1 ? 0 : current;
    const next = images[(start + delta + images.length) % images.length];
    const applied = await applyImage(avatarId, next);

    return applied ? next : null;
}

/**
 * Finds a gallery image by label, file name, or 1-based index.
 * @param {GalleryImage[]} images
 * @param {string} needle
 */
function findImage(images, needle) {
    const query = String(needle).trim();

    if (!query) {
        return null;
    }

    const index = Number(query);

    if (Number.isInteger(index) && index >= 1 && index <= images.length) {
        return images[index - 1];
    }

    const lower = query.toLowerCase();

    return images.find(image => image.label.toLowerCase() === lower)
        ?? images.find(image => image.file.toLowerCase() === lower)
        ?? images.find(image => image.label.toLowerCase().includes(lower))
        ?? images.find(image => image.file.toLowerCase().includes(lower))
        ?? null;
}

/* -------------------------------------------------------------------------- */
/*                                   Locks                                    */
/* -------------------------------------------------------------------------- */

/**
 * Key for the character or group currently in view, matching how SillyTavern
 * keys its own persona connections.
 * @returns {string|null}
 */
function currentConnectionKey() {
    const connection = getCurrentConnectionObj();
    return connection ? `${connection.type}:${connection.id}` : null;
}

/**
 * The chat's pins, one per persona, migrating the single-pin shape older versions wrote.
 * @returns {Record<string, string>}
 */
function getChatLocks() {
    const raw = chat_metadata?.[CHAT_LOCK_KEY];

    if (!raw || typeof raw !== 'object') {
        return {};
    }

    if (typeof raw.avatar === 'string' && typeof raw.file === 'string') {
        const migrated = { [raw.avatar]: raw.file };
        chat_metadata[CHAT_LOCK_KEY] = migrated;
        return migrated;
    }

    return raw;
}

/**
 * The image a chat has pinned for the given persona.
 * @param {string} avatarId
 * @returns {string|null}
 */
function getChatLock(avatarId) {
    const file = getChatLocks()[avatarId];
    return typeof file === 'string' && file ? file : null;
}

/**
 * The image pinned to the character or group currently in view.
 * @param {string} avatarId
 * @returns {string|null}
 */
function getCharacterLock(avatarId) {
    const key = currentConnectionKey();
    return key ? (getMeta(avatarId).locks[key] ?? null) : null;
}

/**
 * Which image should be showing right now, most specific rule first.
 * @param {string} avatarId
 * @returns {string|null}
 */
function resolveLockedFile(avatarId) {
    return getChatLock(avatarId)
        ?? getCharacterLock(avatarId)
        ?? getMeta(avatarId).fallback
        ?? null;
}

/**
 * Reads the state of all three scopes for the persona.
 * @param {string} avatarId
 */
function getLockStates(avatarId) {
    const meta = getMeta(avatarId);
    const active = meta.active;

    return {
        available: {
            default: true,
            character: !!currentConnectionKey(),
            chat: !!getCurrentChatId(),
        },
        locked: {
            default: !!active && meta.fallback === active,
            character: !!active && getCharacterLock(avatarId) === active,
            chat: !!active && getChatLock(avatarId) === active,
        },
    };
}

/**
 * Pins or unpins the persona's active image for one scope.
 * @param {string} avatarId
 * @param {'default'|'character'|'chat'} scope
 */
async function toggleLock(avatarId, scope) {
    const meta = getMeta(avatarId);
    const active = meta.active;

    if (!active) {
        toastr.info(t`Apply an image first, then pin it.`);
        return;
    }

    const states = getLockStates(avatarId);

    if (!states.available[scope]) {
        toastr.info(scope === 'character'
            ? t`Open a character or group chat first.`
            : t`Open a chat first.`);
        return;
    }

    const wasLocked = states.locked[scope];

    if (scope === 'default') {
        meta.fallback = wasLocked ? null : active;
        saveSettingsDebounced();
        return;
    }

    if (scope === 'character') {
        const key = currentConnectionKey();

        if (wasLocked) {
            delete meta.locks[key];
        } else {
            meta.locks[key] = active;
        }

        saveSettingsDebounced();
        return;
    }

    const locks = getChatLocks();

    if (wasLocked) {
        delete locks[avatarId];
    } else {
        locks[avatarId] = active;
    }

    if (Object.keys(locks).length) {
        chat_metadata[CHAT_LOCK_KEY] = locks;
    } else {
        delete chat_metadata[CHAT_LOCK_KEY];
    }

    // Write it now rather than on a debounce: leaving the chat within the next second
    // would otherwise discard the pin the user just set.
    await saveMetadata();
}

/**
 * Applies whatever the current chat and character say this persona should be wearing.
 */
async function applyLockedImage() {
    const avatarId = user_avatar;

    if (!avatarId || applyInFlight) {
        return;
    }

    const target = resolveLockedFile(avatarId);

    if (!target || getMeta(avatarId).active === target) {
        return;
    }

    const images = await listGallery(avatarId);

    if (!images) {
        return;
    }

    const image = images.find(candidate => candidate.file === target);

    if (!image) {
        console.debug('[Persona Gallery] A pinned image no longer exists:', target);
        return;
    }

    await applyImage(avatarId, image);
}

/* -------------------------------------------------------------------------- */
/*                                     UI                                     */
/* -------------------------------------------------------------------------- */

function personaName(avatarId) {
    return power_user.personas?.[avatarId] || avatarId;
}

/**
 * Opens a file picker and returns the chosen files.
 * @param {object} [options]
 * @param {string} [options.accept='image/*']
 * @param {boolean} [options.multiple=true]
 * @returns {Promise<File[]>}
 */
function pickFiles({ accept = 'image/*', multiple = true } = {}) {
    return new Promise(resolve => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = accept;
        input.multiple = multiple;
        input.style.display = 'none';
        document.body.appendChild(input);

        let settled = false;

        const finish = files => {
            if (settled) {
                return;
            }

            settled = true;
            input.remove();
            resolve(files);
        };

        input.addEventListener('change', () => finish(Array.from(input.files || [])), { once: true });

        if ('oncancel' in input) {
            // Modern browsers say so when the dialog is dismissed.
            input.addEventListener('cancel', () => finish([]), { once: true });
        } else {
            // Older ones do not, so give up a while after focus returns. The change event
            // normally lands first; the delay is generous so a slow selection is not lost.
            window.addEventListener('focus', () => setTimeout(() => finish([]), 2500), { once: true });
        }

        input.click();
    });
}

/**
 * Adds files to a gallery and reports the result.
 * @param {string} avatarId
 * @param {File[]} files
 */
async function addAndReport(avatarId, files) {
    const saved = await addImages(avatarId, files);

    if (saved.length === 1) {
        toastr.success(t`Added 1 image.`);
    } else if (saved.length > 1) {
        toastr.success(t`Added ${saved.length} images.`);
    }

    return saved.length;
}

/**
 * Builds the gallery grid inside an already-open popup.
 * @param {HTMLElement} container
 * @param {string} avatarId
 */
async function renderGallery(container, avatarId) {
    const body = container.querySelector('.pg-body');
    const count = container.querySelector('.pg-count');
    const header = container.querySelector('.pg-current-avatar');
    const meta = getMeta(avatarId);

    if (header instanceof HTMLImageElement) {
        header.src = getThumbnailUrl('persona', avatarId, true);
    }

    // Describe all needs the vision model, so it stays out of the way until one is set up,
    // except in description mode, where clicking it explains what is missing.
    const canDescribeAll = isDescriptionMode() || !getDescribeSetupProblem();
    container.querySelector('.pg-describe-all')?.classList.toggle('displayNone', !canDescribeAll);

    const compact = !!getSettings().compactGrid;
    const density = container.querySelector('.pg-density');
    container.classList.toggle('pg-compact', compact);

    if (density) {
        density.classList.toggle('fa-table-cells', !compact);
        density.classList.toggle('fa-table-cells-large', compact);
        density.title = compact ? t`Show larger tiles` : t`Show smaller tiles, to fit more on screen`;
        density.setAttribute('aria-label', density.title);
        density.setAttribute('aria-pressed', String(compact));
    }

    // jQuery UI keeps its own record of each grid, which outlives the nodes unless told.
    $(body).find('.pg-grid').each(function () {
        if ($(this).sortable('instance')) {
            $(this).sortable('destroy');
        }
    });

    body.innerHTML = '';
    body.classList.add('pg-loading');

    const images = await listGallery(avatarId);
    body.classList.remove('pg-loading');
    renderLockRow(container, avatarId);

    if (!images) {
        count.textContent = '';
        container.querySelector('.pg-chips').innerHTML = '';
        const failed = document.createElement('div');
        failed.classList.add('pg-empty');
        failed.textContent = t`Could not read the gallery folder. Check the SillyTavern server log.`;
        body.appendChild(failed);
        return;
    }

    count.textContent = images.length === 1 ? t`1 image` : t`${images.length} images`;

    const replaceNote = container.querySelector('.pg-replace-note');
    const replacedBy = meta.replacedBy ? images.find(image => image.file === meta.replacedBy) : null;
    replaceNote?.classList.toggle('displayNone', !replacedBy);

    if (replaceNote && replacedBy) {
        replaceNote.textContent = t`${replacedBy.label || replacedBy.file}'s text is standing in for ${personaName(avatarId)}'s persona description. Switch to an image without Replace persona description ticked to bring the original back.`;
    }
    container.querySelector('.pg-order-reset')?.classList.toggle('displayNone', !(Array.isArray(meta.order) && meta.order.length));

    // The group being looked at may have been renamed or deleted since it was chosen.
    const view = activeGallery?.container === container ? activeGallery : null;

    if (view && view.filter !== null && view.filter !== UNGROUPED && !meta.groups.includes(view.filter)) {
        view.filter = null;
    }

    const filter = view?.filter ?? null;
    renderChips(container, avatarId, images, filter);

    if (!images.length && !meta.groups.length) {
        const empty = document.createElement('div');
        empty.classList.add('pg-empty');
        empty.textContent = t`No images yet. Use Add images, or drop image files onto this window.`;
        body.appendChild(empty);
        return;
    }

    // Tile numbers count through the whole gallery, since slash commands use them.
    const numbers = new Map(images.map((image, index) => [image.file, index + 1]));

    /** @type {{ group: string|undefined, images: GalleryImage[] }[]} */
    const sections = [];

    if (!meta.groups.length) {
        sections.push({ group: undefined, images });
    } else {
        for (const group of meta.groups) {
            sections.push({ group, images: images.filter(image => image.group === group) });
        }

        const loose = images.filter(image => image.group === UNGROUPED);

        if (loose.length || filter === UNGROUPED) {
            sections.push({ group: UNGROUPED, images: loose });
        }
    }

    for (const section of sections) {
        if (filter !== null && section.group !== filter) {
            continue;
        }

        const grid = document.createElement('div');
        grid.classList.add('pg-grid');

        if (section.group === undefined) {
            body.appendChild(grid);
        } else {
            // Looking at one group on its own, there is nothing to fold away.
            const folded = filter === null && meta.collapsed.includes(section.group);
            const wrapper = document.createElement('div');
            wrapper.classList.add('pg-section');
            wrapper.classList.toggle('pg-folded', folded);
            grid.dataset.group = section.group;
            grid.dataset.empty = t`No images here yet. Drag some in, or use an image's Move to a group button.`;
            wrapper.append(buildSectionHead(container, avatarId, section.group, section.images.length, folded), grid);
            body.appendChild(wrapper);

            if (folded) {
                continue;
            }
        }

        setupGridSorting(container, avatarId, grid);

        for (const image of section.images) {
            grid.appendChild(buildTile(container, avatarId, image, numbers.get(image.file), meta));
        }
    }

    ensureThumbs(avatarId, images);
}

/**
 * Paints the row of group chips above the grid: one to show everything, one per group,
 * and one that makes a new group.
 * @param {HTMLElement} container
 * @param {string} avatarId
 * @param {GalleryImage[]} images
 * @param {string|null} filter The group on show, or null for all of them.
 */
function renderChips(container, avatarId, images, filter) {
    const row = container.querySelector('.pg-chips');
    const meta = getMeta(avatarId);
    row.innerHTML = '';

    const addChip = (text, value, total) => {
        const chip = document.createElement('div');
        chip.className = 'pg-chip interactable';
        chip.tabIndex = 0;
        chip.setAttribute('role', 'button');
        chip.setAttribute('aria-pressed', String(filter === value));
        chip.classList.toggle('pg-chip-active', filter === value);

        const name = document.createElement('span');
        name.textContent = text;
        const number = document.createElement('small');
        number.textContent = String(total);
        chip.append(name, number);

        chip.addEventListener('click', async () => {
            if (activeGallery?.container === container) {
                activeGallery.filter = value;
                await renderGallery(container, avatarId);
            }
        });

        row.appendChild(chip);
    };

    if (meta.groups.length) {
        addChip(t`All`, null, images.length);

        for (const group of meta.groups) {
            addChip(group, group, images.filter(image => image.group === group).length);
        }

        const loose = images.filter(image => image.group === UNGROUPED).length;

        if (loose) {
            addChip(t`Ungrouped`, UNGROUPED, loose);
        }
    }

    const add = document.createElement('div');
    add.className = 'pg-chip pg-chip-new interactable';
    add.tabIndex = 0;
    add.title = t`Make a group, to keep a set of images together`;
    add.setAttribute('role', 'button');
    add.innerHTML = '<i class="fa-solid fa-folder-plus"></i>';
    const addText = document.createElement('span');
    addText.textContent = t`New group`;
    add.appendChild(addText);

    add.addEventListener('click', async () => {
        if (await createGroup(avatarId) && activeGallery?.container === container) {
            await renderGallery(container, avatarId);
        }
    });

    row.appendChild(add);
}

/**
 * Builds the heading of a group's section: its name, which folds it, and its buttons.
 * @param {HTMLElement} container
 * @param {string} avatarId
 * @param {string} group A group name, or an empty string for the ungrouped images.
 * @param {number} total How many images the group holds.
 * @param {boolean} folded
 */
function buildSectionHead(container, avatarId, group, total, folded) {
    const meta = getMeta(avatarId);
    const head = document.createElement('div');
    head.classList.add('pg-section-head');

    const toggle = document.createElement('div');
    toggle.className = 'pg-section-toggle interactable';
    toggle.tabIndex = 0;
    toggle.setAttribute('role', 'button');
    toggle.setAttribute('aria-expanded', String(!folded));
    toggle.innerHTML = `<i class="fa-solid ${folded ? 'fa-chevron-right' : 'fa-chevron-down'} fa-fw"></i>`;

    const name = document.createElement('span');
    name.classList.add('pg-section-name');
    name.textContent = group || t`Ungrouped`;
    const number = document.createElement('small');
    number.classList.add('opacity50p');
    number.textContent = String(total);
    toggle.append(name, number);

    const redraw = async () => {
        if (activeGallery?.container === container) {
            await renderGallery(container, avatarId);
        }
    };

    toggle.addEventListener('click', async () => {
        meta.collapsed = meta.collapsed.includes(group)
            ? meta.collapsed.filter(item => item !== group)
            : [...meta.collapsed, group];
        saveSettingsDebounced();
        await redraw();
    });

    head.appendChild(toggle);

    if (!group) {
        return head;
    }

    const addButton = (icon, title, run) => {
        const button = document.createElement('i');
        button.className = `fa-solid ${icon} pg-section-action interactable`;
        button.tabIndex = 0;
        button.title = title;
        button.setAttribute('role', 'button');
        button.setAttribute('aria-label', `${title}: ${group}`);
        button.addEventListener('click', async () => {
            if (await run() !== false) {
                await redraw();
            }
        });
        head.appendChild(button);
        return button;
    };

    const index = meta.groups.indexOf(group);
    addButton('fa-arrow-up', t`Move this group up`, () => moveGroup(avatarId, group, -1))
        .classList.toggle('pg-section-action-off', index === 0);
    addButton('fa-arrow-down', t`Move this group down`, () => moveGroup(avatarId, group, 1))
        .classList.toggle('pg-section-action-off', index === meta.groups.length - 1);

    addButton('fa-pencil', t`Rename this group`, async () => {
        const renamed = await renameGroup(avatarId, group);

        if (renamed && activeGallery?.container === container && activeGallery.filter === group) {
            activeGallery.filter = renamed;
        }

        return !!renamed;
    });

    addButton('fa-trash-can', t`Remove this group`, async () => {
        if (total) {
            const confirmed = await Popup.show.confirm(
                t`Remove the group ${group}?`,
                t`Its images stay in the gallery, in no group.`,
            );

            if (confirmed !== POPUP_RESULT.AFFIRMATIVE) {
                return false;
            }
        }

        deleteGroup(avatarId, group);
    });

    return head;
}

/**
 * Builds one image's tile.
 * @param {HTMLElement} container
 * @param {string} avatarId
 * @param {GalleryImage} image
 * @param {number} number The image's place in the whole gallery, from 1.
 * @param {object} meta The persona's gallery record.
 */
function buildTile(container, avatarId, image, number, meta) {
    const name = image.label || image.file;
    const tile = document.createElement('div');
    // 'interactable' hands the tile to SillyTavern's keyboard layer: focusable, Enter and Space click.
    tile.classList.add('pg-item', 'interactable');
    tile.dataset.file = image.file;
    tile.title = t`Click to use this image for the persona`;
    tile.setAttribute('role', 'button');
    tile.setAttribute('aria-label', t`Use ${name} for this persona`);

    if (meta.active === image.file) {
        tile.classList.add('pg-active');
    }

    const img = document.createElement('img');
    img.src = image.thumb || image.url;
    img.loading = 'lazy';
    img.alt = name;
    // The browser's own image drag would fight the tile reordering.
    img.draggable = false;
    tile.appendChild(img);

    const badge = document.createElement('div');
    badge.classList.add('pg-index');
    badge.textContent = String(number);
    tile.appendChild(badge);

    const label = document.createElement('div');
    label.classList.add('pg-label');
    label.textContent = image.label || t`Untitled`;
    label.classList.toggle('pg-untitled', !image.label);

    const addAction = (parent, classes, title, ariaLabel) => {
        const button = document.createElement('i');
        button.className = `fa-solid ${classes} pg-action interactable`;
        button.title = title;
        button.setAttribute('role', 'button');
        button.setAttribute('aria-label', ariaLabel);
        parent.appendChild(button);
        return button;
    };

    // On the label bar rather than with the hover actions, so it is always in view and
    // shows at a glance which images have a description. Shown whatever the send
    // setting, since {{galleryLook}} sends descriptions on its own.
    const described = !!meta.descriptions[image.file]?.text;
    const replaces = described && !!meta.descriptions[image.file]?.replaces;
    const footer = document.createElement('div');
    footer.classList.add('pg-footer');
    footer.appendChild(label);

    addAction(
        footer,
        `${replaces ? 'fa-masks-theater' : 'fa-align-left'} pg-describe`,
        replaces
            ? t`Replaces the persona description while applied. Click to read or edit it.`
            : described ? t`Read or edit the description` : t`Write or generate a description`,
        t`Description of ${name}`,
    ).classList.toggle('pg-described', described);

    // Stands in for the hover buttons where there is no hover, or no room for them.
    addAction(footer, 'fa-ellipsis-vertical pg-more', t`Label, group, description, delete`, t`More for ${name}`);
    tile.appendChild(footer);

    const top = document.createElement('div');
    top.classList.add('pg-top');

    const actions = document.createElement('div');
    actions.classList.add('pg-actions');
    addAction(actions, 'fa-tag pg-rename', t`Set a label`, t`Set a label for ${name}`);
    addAction(actions, 'fa-folder pg-group', t`Move to a group`, t`Move ${name} to a group`);
    addAction(actions, 'fa-trash-can pg-delete', t`Delete this image`, t`Delete ${name}`);
    top.appendChild(actions);

    const star = addAction(
        top,
        'fa-star pg-fav',
        image.favorite ? t`Starred: shown in the chat bar menu. Click to unstar.` : t`Star it, to show it in the chat bar menu`,
        image.favorite ? t`Unstar ${name}` : t`Star ${name}`,
    );
    star.classList.toggle('pg-fav-on', !!image.favorite);
    star.setAttribute('aria-pressed', String(!!image.favorite));

    tile.appendChild(top);
    tile.addEventListener('click', event => onTileClick(event, container, avatarId, image));
    return tile;
}

/**
 * Paints the three pin buttons to match the current chat and character.
 * @param {HTMLElement} container
 * @param {string} avatarId
 */
function renderLockRow(container, avatarId) {
    const states = getLockStates(avatarId);
    const hasActive = !!getMeta(avatarId).active;

    container.querySelectorAll('.pg-lock').forEach(button => {
        const scope = button.getAttribute('data-scope');
        const locked = states.locked[scope];
        const usable = states.available[scope] && hasActive;

        button.classList.toggle('pg-locked', locked);
        button.classList.toggle('pg-lock-unavailable', !usable);
        button.setAttribute('role', 'button');
        button.setAttribute('aria-pressed', String(locked));
        button.setAttribute('aria-disabled', String(!usable));

        const icon = button.querySelector('i');
        icon.classList.toggle('fa-lock', locked);
        icon.classList.toggle('fa-unlock', !locked);
    });
}

/**
 * Handles a click anywhere on a gallery tile.
 * @param {MouseEvent} event
 * @param {HTMLElement} container
 * @param {string} avatarId
 * @param {GalleryImage} image
 */
async function onTileClick(event, container, avatarId, image) {
    const target = /** @type {HTMLElement} */ (event.target);

    if (tileDragged) {
        return;
    }

    const action = ['describe', 'rename', 'group', 'delete', 'fav', 'more'].find(name => target.classList.contains(`pg-${name}`));

    if (!action) {
        // applyImage repaints the open gallery, including the header avatar.
        await applyImage(avatarId, image);
        return;
    }

    event.stopPropagation();
    await runTileAction(action === 'more' ? await openTileMenu(image) : action, container, avatarId, image);
}

/**
 * Lists a tile's actions as full-width buttons, for touch screens and small tiles.
 * @param {GalleryImage} image
 * @returns {Promise<string|null>} The action picked, or null.
 */
async function openTileMenu(image) {
    return await pickFromList(image.label || image.file, [
        ['rename', 'fa-tag', t`Set a label`],
        ['group', 'fa-folder', t`Move to a group`],
        ['describe', 'fa-align-left', t`Description`],
        ['delete', 'fa-trash-can', t`Delete this image`],
    ]);
}

/**
 * Shows a short list of choices as buttons.
 * @param {string} title
 * @param {string[][]} options Each a value, an icon class and the text shown.
 * @param {string|null} [current] The value to mark as the one in force.
 * @returns {Promise<string|null>} The value picked, or null.
 */
async function pickFromList(title, options, current = null) {
    let chosen = null;

    // Built from nodes, not markup: labels and group names are user text.
    const content = document.createElement('div');
    content.classList.add('pg-choice-list');

    const heading = document.createElement('h3');
    heading.textContent = title;
    content.appendChild(heading);

    const popup = new Popup(content, POPUP_TYPE.TEXT, '', { okButton: false, cancelButton: t`Cancel` });

    for (const [value, icon, text] of options) {
        const button = document.createElement('div');
        button.className = 'menu_button menu_button_icon interactable';
        button.tabIndex = 0;
        button.setAttribute('role', 'button');
        button.classList.toggle('pg-choice-current', value === current);

        const glyph = document.createElement('i');
        glyph.className = `fa-solid ${icon} fa-fw`;
        const caption = document.createElement('span');
        caption.textContent = text;
        button.append(glyph, caption);

        button.addEventListener('click', () => {
            chosen = value;
            popup.complete(POPUP_RESULT.AFFIRMATIVE);
        });

        content.appendChild(button);
    }

    await popup.show();
    return popup.result === POPUP_RESULT.AFFIRMATIVE ? chosen : null;
}

/**
 * Carries out one of a tile's actions and redraws the gallery.
 * @param {string|null} action
 * @param {HTMLElement} container
 * @param {string} avatarId
 * @param {GalleryImage} image
 */
async function runTileAction(action, container, avatarId, image) {
    const redraw = async () => {
        if (activeGallery?.container === container) {
            await renderGallery(container, avatarId);
        }
    };

    if (action === 'fav') {
        toggleFavorite(avatarId, image.file);
        await redraw();
        return;
    }

    if (action === 'describe') {
        await openDescriptionEditor(avatarId, image);
        await redraw();
        return;
    }

    if (action === 'rename') {
        const value = await Popup.show.input(t`Label for this image`, null, image.label);

        if (value === null) {
            return;
        }

        const trimmed = String(value).trim();
        const meta = getMeta(avatarId);

        if (trimmed) {
            meta.labels[image.file] = trimmed;
        } else {
            delete meta.labels[image.file];
        }

        saveSettingsDebounced();
        await redraw();
        return;
    }

    if (action === 'group') {
        const meta = getMeta(avatarId);
        // Neither can be typed as a group name, so they cannot clash with one.
        const NEW_GROUP = '\n new';
        const NO_GROUP = '\n none';
        const current = groupOfFile(meta, image.file);

        const picked = await pickFromList(t`Group for ${image.label || image.file}`, [
            ...meta.groups.map(group => [group, 'fa-folder', group]),
            [NO_GROUP, 'fa-folder-minus', t`No group`],
            [NEW_GROUP, 'fa-folder-plus', t`New group…`],
        ], current || NO_GROUP);

        if (picked === null) {
            return;
        }

        const group = picked === NEW_GROUP ? await createGroup(avatarId) : picked === NO_GROUP ? UNGROUPED : picked;

        if (group === null) {
            return;
        }

        setImageGroup(avatarId, image.file, group);
        await redraw();
        return;
    }

    if (action === 'delete') {
        if (getSettings().confirmDelete) {
            const confirmed = await Popup.show.confirm(
                t`Delete this image?`,
                t`It is removed from the gallery folder. The persona and its current avatar are not affected.`,
            );

            if (confirmed !== POPUP_RESULT.AFFIRMATIVE) {
                return;
            }
        }

        await deleteImage(avatarId, image);
        await redraw();
    }
}

/**
 * Describes one image from the gallery, keeping the user informed, since a vision call
 * can take several seconds.
 * @param {string} avatarId
 * @param {GalleryImage} image
 * @param {boolean} force
 * @returns {Promise<boolean>} Whether a description is now stored.
 */
async function describeWithFeedback(avatarId, image, force) {
    const problem = getDescribeSetupProblem();

    if (problem) {
        toastr.warning(problem);
        return false;
    }

    const pending = toastr.info(t`Describing ${image.label || image.file}…`, '', { timeOut: 0, extendedTimeOut: 0 });

    try {
        await describeImage(avatarId, image, { force });
        return true;
    } catch (error) {
        console.error('[Persona Gallery] Could not describe an image', error);
        toastr.error(String(error?.message || error), t`Could not describe the image`);
        return false;
    } finally {
        toastr.clear(pending);
    }
}

/**
 * Opens an image's description for writing by hand, or for asking the vision model and
 * correcting what it says. Its take is only a starting point; the user knows the persona.
 * @param {string} avatarId
 * @param {GalleryImage} image
 */
async function openDescriptionEditor(avatarId, image) {
    // Unsaved typing and ticking, kept across a describe attempt.
    let draft = null;
    let draftReplaces = null;

    // Describing reopens the editor with the new text, so the loop ends on save or cancel.
    while (true) {
        const entry = getSettings().meta[avatarId]?.descriptions?.[image.file];
        const stored = entry?.text || '';
        const storedReplaces = !!entry?.replaces;

        // Built from nodes, not markup: the label is user text and must not be parsed as HTML.
        const content = document.createElement('div');
        const heading = document.createElement('h3');
        heading.textContent = image.label ? t`Description of ${image.label}` : t`Image description`;
        const source = document.createElement('small');
        source.classList.add('opacity50p');
        const when = stored ? new Date(entry.at).toLocaleString() : '';

        if (!stored) {
            source.textContent = t`Write what this image shows, or ask the vision model set in Image Captioning.`;
        } else if (!entry.model) {
            source.textContent = t`Written by hand, ${when}.`;
        } else {
            source.textContent = entry.edited ? t`Written by ${entry.model}, edited ${when}.` : t`Written by ${entry.model}, ${when}.`;
        }

        const replaceLabel = document.createElement('label');
        replaceLabel.classList.add('checkbox_label', 'pg-replace-toggle');
        const replace = document.createElement('input');
        replace.type = 'checkbox';
        replace.checked = draftReplaces ?? storedReplaces;
        const replaceText = document.createElement('span');
        replaceText.textContent = t`Replace persona description`;
        replaceLabel.append(replace, replaceText);

        const where = document.createElement('small');
        where.classList.add('opacity50p');
        const explainWhere = () => {
            where.textContent = replace.checked
                ? t`While this image is applied, this text is ${personaName(avatarId)}'s whole persona description, wherever your preset uses it. The original comes back when you switch to an image without this ticked.`
                : isDescriptionMode()
                    ? t`Sent in place of the image, through {{galleryLook}} or on your latest message.`
                    : t`Sent wherever {{galleryLook}} appears in the prompt.`;
        };
        explainWhere();
        replace.addEventListener('change', explainWhere);

        content.append(heading, source, replaceLabel, where);

        const popup = new Popup(content, POPUP_TYPE.INPUT, draft ?? stored, {
            rows: 10,
            wide: true,
            okButton: t`Save`,
            cancelButton: t`Cancel`,
            customButtons: [{
                text: stored ? t`Describe again` : t`Describe with vision model`,
                icon: stored ? 'fa-rotate' : 'fa-eye',
                result: RESULT_REDESCRIBE,
            }],
        });

        await popup.show();

        if (popup.result === RESULT_REDESCRIBE) {
            draft = String(popup.value ?? '');
            draftReplaces = replace.checked;

            if (await describeWithFeedback(avatarId, image, true)) {
                draft = null;
            }

            continue;
        }

        if (popup.result !== POPUP_RESULT.AFFIRMATIVE) {
            return;
        }

        // The persona may have been deleted while the editor was open; don't revive it.
        const meta = getSettings().meta[avatarId];

        if (!meta?.descriptions) {
            return;
        }

        const text = String(popup.value ?? '').trim();
        const textChanged = text !== stored.trim();

        // Saving untouched text must not mark the vision model's description as edited.
        if (!textChanged && replace.checked === storedReplaces) {
            return;
        }

        if (!text) {
            // In description mode, an emptied description is written again when next needed.
            delete meta.descriptions[image.file];
        } else {
            const next = !entry
                ? { text, model: '', at: Date.now() }
                : textChanged
                    ? { ...entry, text, at: Date.now(), ...(entry.model ? { edited: true } : {}) }
                    : { ...entry };

            if (replace.checked) {
                next.replaces = true;
            } else {
                delete next.replaces;
            }

            meta.descriptions[image.file] = next;
        }

        saveSettingsDebounced();
        syncPersonaDescription(avatarId, { announce: true });
        return;
    }
}

/* -------------------------------------------------------------------------- */
/*                       Replacing the persona description                    */
/* -------------------------------------------------------------------------- */

/**
 * The persona's description as SillyTavern currently holds it.
 * @param {string} avatarId
 * @returns {string}
 */
function readPersonaDescription(avatarId) {
    if (avatarId === user_avatar) {
        return String(power_user.persona_description ?? '');
    }

    return String(power_user.persona_descriptions?.[avatarId]?.description ?? '');
}

/**
 * Sets the persona's description the way typing in Persona Management would, so every
 * preset, macro and prompt position that uses it picks the change up.
 * @param {string} avatarId
 * @param {string} text
 */
function writePersonaDescription(avatarId, text) {
    const descriptor = avatarId === user_avatar
        ? getOrCreatePersonaDescriptor()
        : power_user.persona_descriptions?.[avatarId];

    if (descriptor) {
        descriptor.description = text;
    }

    if (avatarId === user_avatar) {
        power_user.persona_description = text;
        setPersonaDescription();
    }

    // The persona list shows each description under its name.
    document.querySelectorAll('.avatar-container').forEach(card => {
        if (card instanceof HTMLElement && card.dataset.avatarId === avatarId) {
            $(card).find('.ch_description')
                .text(text || $('#user_avatar_block').attr('no_desc_text') || '')
                .toggleClass('text_muted', !text);
        }
    });

    saveSettingsDebounced();

    if (event_types.PERSONA_UPDATED) {
        eventSource.emit(event_types.PERSONA_UPDATED, avatarId);
    }
}

/**
 * Makes the persona's description match the applied image: that image's text when it is
 * ticked to replace the persona description, otherwise the persona's own description,
 * which is set aside in the gallery record while it is replaced and put back afterwards.
 * Anything typed into Persona Management while an image's text was standing in is kept
 * as that image's text, since that is what was being edited.
 * @param {string} avatarId
 * @param {object} [options]
 * @param {boolean} [options.announce=false] Say so when the description changes.
 */
function syncPersonaDescription(avatarId, { announce = false } = {}) {
    const meta = avatarId ? getSettings().meta[avatarId] : null;

    if (!meta) {
        return;
    }

    const descriptions = meta.descriptions ?? {};
    const current = readPersonaDescription(avatarId);

    if (meta.replacedBy && typeof meta.replacedText === 'string' && current !== meta.replacedText && current.trim()) {
        const shown = descriptions[meta.replacedBy];

        if (shown?.replaces) {
            shown.text = current;
            shown.at = Date.now();

            if (shown.model) {
                shown.edited = true;
            }
        }
    }

    const entry = meta.active ? descriptions[meta.active] : null;
    const replacement = entry?.replaces && entry.text?.trim() ? entry : null;

    if (replacement) {
        if (!meta.replacedBy) {
            meta.baseDescription = current;
        }

        const changed = current !== replacement.text;
        meta.replacedBy = meta.active;
        meta.replacedText = replacement.text;
        saveSettingsDebounced();

        if (changed) {
            writePersonaDescription(avatarId, replacement.text);

            if (announce) {
                const label = getMeta(avatarId).labels[meta.active] || meta.active;
                toastr.info(t`${personaName(avatarId)}'s persona description is now ${label}'s text.`);
            }
        }

        return;
    }

    if (meta.replacedBy) {
        const original = typeof meta.baseDescription === 'string' ? meta.baseDescription : '';
        delete meta.replacedBy;
        delete meta.replacedText;
        delete meta.baseDescription;
        saveSettingsDebounced();
        writePersonaDescription(avatarId, original);

        if (announce) {
            toastr.info(t`${personaName(avatarId)}'s own persona description is back.`);
        }
    }
}

/**
 * Describes every image in a persona's gallery that has no description yet.
 * @param {string} avatarId
 */
async function describeAll(avatarId) {
    const problem = getDescribeSetupProblem();

    if (problem) {
        toastr.warning(problem);
        return;
    }

    const images = await listGallery(avatarId);

    if (!images) {
        toastr.error(t`Could not read this persona's gallery.`);
        return;
    }

    const descriptions = getMeta(avatarId).descriptions;
    const missing = images.filter(image => !descriptions[image.file]?.text);

    if (!missing.length) {
        toastr.info(t`Every image already has a description.`);
        return;
    }

    let done = 0;
    let failed = 0;
    const pending = toastr.info(
        missing.length === 1 ? t`Describing 1 image…` : t`Describing ${missing.length} images…`,
        '',
        { timeOut: 0, extendedTimeOut: 0 },
    );

    try {
        await runLimited(missing, 3, async image => {
            try {
                await describeImage(avatarId, image);
                done++;
            } catch (error) {
                failed++;
                console.error('[Persona Gallery] Could not describe', image.file, error);
            }
        });
    } finally {
        toastr.clear(pending);
    }

    if (failed) {
        toastr.warning(t`Described ${done} of ${missing.length} images. The rest failed; the browser console has the reason.`);
    } else {
        toastr.success(done === 1 ? t`Described 1 image.` : t`Described ${done} images.`);
    }
}

/**
 * Opens the gallery for a persona.
 * @param {string} avatarId
 */
async function openGallery(avatarId) {
    if (!avatarId) {
        toastr.warning(t`Select a persona first.`);
        return;
    }

    if (activeGallery) {
        console.debug('[Persona Gallery] A gallery is already open.');
        return;
    }

    const container = document.createElement('div');
    container.classList.add('persona-gallery-popup');
    container.innerHTML = `
        <div class="pg-header flex-container alignitemscenter">
            <img class="pg-current-avatar" src="${getThumbnailUrl('persona', avatarId, true)}" alt="">
            <div class="flex1 pg-heading">
                <h3 class="margin0"></h3>
                <small class="pg-count opacity50p"></small>
                <small class="pg-order-reset interactable displayNone" role="button"></small>
            </div>
            <div class="pg-describe-all menu_button menu_button_icon displayNone">
                <i class="fa-solid fa-align-left"></i>
                <span></span>
            </div>
            <div class="pg-add menu_button menu_button_icon">
                <i class="fa-solid fa-plus"></i>
                <span></span>
            </div>
            <div class="pg-export menu_button fa-solid fa-file-export" role="button"></div>
            <div class="pg-import menu_button fa-solid fa-file-import" role="button"></div>
            <div class="pg-density menu_button fa-solid fa-table-cells" role="button"></div>
            <div class="pg-close menu_button fa-solid fa-xmark" role="button"></div>
        </div>
        <div class="pg-replace-note displayNone"></div>
        <div class="pg-chips"></div>
        <div class="pg-body"></div>
        <div class="pg-locks flex-container alignitemscenter">
            <span class="pg-locks-label opacity50p"></span>
            <div class="pg-lock menu_button menu_button_icon" data-scope="default">
                <i class="fa-solid fa-unlock fa-fw"></i><span></span>
            </div>
            <div class="pg-lock menu_button menu_button_icon" data-scope="character">
                <i class="fa-solid fa-unlock fa-fw"></i><span></span>
            </div>
            <div class="pg-lock menu_button menu_button_icon" data-scope="chat">
                <i class="fa-solid fa-unlock fa-fw"></i><span></span>
            </div>
        </div>
        <div class="pg-hint opacity50p"></div>
    `;

    container.querySelector('.pg-heading h3').textContent = personaName(avatarId);
    container.querySelector('.pg-add span').textContent = t`Add images`;
    container.querySelector('.pg-describe-all span').textContent = t`Describe all`;
    container.querySelector('.pg-describe-all').title = t`Describe every image that has no description yet`;
    container.querySelector('.pg-order-reset').textContent = t`Back to date order`;
    container.querySelector('.pg-order-reset').title = t`Forget the order you dragged the images into`;
    container.querySelector('.pg-export').title = t`Export this gallery as one file: images, labels, descriptions, order and pins`;
    container.querySelector('.pg-export').setAttribute('aria-label', t`Export this gallery`);
    container.querySelector('.pg-import').title = t`Import a gallery file into this persona`;
    container.querySelector('.pg-import').setAttribute('aria-label', t`Import a gallery file`);
    container.querySelector('.pg-close').title = t`Close the gallery`;
    container.querySelector('.pg-close').setAttribute('aria-label', t`Close the gallery`);
    container.querySelector('.pg-locks-label').textContent = t`Pin the current image to:`;
    container.querySelector('.pg-hint').textContent =
        t`Click an image to make it this persona's avatar. Star the ones the chat bar menu should show. Drag images to arrange them or to move them between groups. Drop image files here to add them.`;

    const lockLabels = {
        default: t`Default`,
        character: t`Character`,
        chat: t`Chat`,
    };

    const lockTitles = {
        default: t`Use this image whenever no chat or character asks for another one.`,
        character: t`Use this image while this character or group is open.`,
        chat: t`Use this image while this chat is open.`,
    };

    container.querySelectorAll('.pg-lock').forEach(button => {
        const scope = button.getAttribute('data-scope');
        button.querySelector('span').textContent = lockLabels[scope];
        button.title = lockTitles[scope];
        button.addEventListener('click', async () => {
            await toggleLock(avatarId, scope);
            renderLockRow(container, avatarId);
        });
    });

    const meta = getMeta(avatarId);
    const existing = await listGallery(avatarId, { fresh: true });

    // A failed listing must not look like an empty gallery, or the import would
    // overwrite the saved original with whatever is applied right now.
    if (existing && !existing.length && !meta.imported && getSettings().autoImportCurrent) {
        await importCurrentAvatar(avatarId);
    }

    container.querySelector('.pg-describe-all').addEventListener('click', async () => {
        await describeAll(avatarId);

        if (activeGallery?.container === container) {
            await renderGallery(container, avatarId);
        }
    });

    container.querySelector('.pg-add').addEventListener('click', async () => {
        const files = await pickFiles();

        if (!files.length) {
            return;
        }

        await addAndReport(avatarId, files);
        await renderGallery(container, avatarId);
    });

    container.querySelector('.pg-order-reset').addEventListener('click', async () => {
        getMeta(avatarId).order = null;
        saveSettingsDebounced();
        await renderGallery(container, avatarId);
    });

    container.querySelector('.pg-export').addEventListener('click', () => exportGallery(avatarId));

    container.querySelector('.pg-density').addEventListener('click', async () => {
        getSettings().compactGrid = !getSettings().compactGrid;
        saveSettingsDebounced();
        await renderGallery(container, avatarId);
    });

    container.querySelector('.pg-import').addEventListener('click', async () => {
        if (await importGallery(avatarId) && activeGallery?.container === container) {
            await renderGallery(container, avatarId);
        }
    });

    setupReordering(container, avatarId);

    // The handler delegates from document.body, so it needs a selector string rather than the node.
    const dropHandler = new DragAndDropHandler('.persona-gallery-popup', async files => {
        const images = files.filter(file => file.type.startsWith('image/'));

        if (!images.length) {
            return;
        }

        await addAndReport(avatarId, images);
        await renderGallery(container, avatarId);
    });

    activeGallery = { container, avatarId, filter: null };

    const popup = new Popup(container, POPUP_TYPE.DISPLAY, '', {
        wider: true,
        large: true,
        allowVerticalScrolling: true,
        leftAlign: true,
        onClose: () => {
            dropHandler.destroy();
            activeGallery = null;
        },
    });

    // On a phone the popup fills the screen, which leaves SillyTavern's own close button
    // half off the top corner and no backdrop to tap, so the gallery brings its own.
    container.querySelector('.pg-close').addEventListener('click', () => popup.complete(POPUP_RESULT.CANCELLED));

    // Shown first, drawn second: until it is shown the popup's content sits in a template
    // document, where jQuery UI cannot measure the grids it is asked to make sortable.
    const closed = popup.show();
    await renderGallery(container, avatarId);
    await closed;
}

/**
 * Lets the tiles be dragged into the persona's own order. That order then decides the
 * chat bar menu, Shift-click cycling, the numbers slash commands use, and which images
 * the whole-gallery send takes first. Uses SillyTavern's bundled jQuery UI, which works
 * by mouse and, through touch-punch, by touch; the browser's own drag and drop would set
 * off the drop-files-here overlay.
 * @param {HTMLElement} container
 * @param {string} avatarId
 */
function setupReordering(container, avatarId) {
    const body = container.querySelector('.pg-body');

    // On a touch screen a swipe across the grid has to scroll it, so tiles are moved by
    // their number badge instead, and the buttons that otherwise wait for a hover go
    // behind a button that is always there.
    const touch = !!window.matchMedia?.('(pointer: coarse)').matches || !!window.matchMedia?.('(hover: none)').matches;
    container.classList.toggle('pg-touch', touch);

    // Ctrl and the arrow keys move a focused tile, for anyone not using a mouse.
    body.addEventListener('keydown', event => {
        const tile = event.target instanceof HTMLElement ? event.target.closest('.pg-item') : null;

        if (!(tile instanceof HTMLElement) || !(event.ctrlKey || event.metaKey) || !['ArrowLeft', 'ArrowRight'].includes(event.key)) {
            return;
        }

        event.preventDefault();
        event.stopPropagation();

        const arrangement = readArrangement(container);
        const section = arrangement.find(item => item.files.includes(tile.dataset.file));
        const from = section.files.indexOf(tile.dataset.file);
        const to = from + (event.key === 'ArrowLeft' ? -1 : 1);

        if (to < 0 || to >= section.files.length) {
            return;
        }

        section.files.splice(to, 0, section.files.splice(from, 1)[0]);
        saveArrangement(container, avatarId, arrangement, tile.dataset.file);
    });
}

/**
 * Makes one grid's tiles draggable, within it and into the other groups' grids.
 * @param {HTMLElement} container
 * @param {string} avatarId
 * @param {HTMLElement} grid
 */
function setupGridSorting(container, avatarId, grid) {
    $(grid).sortable({
        items: '> .pg-item',
        handle: container.classList.contains('pg-touch') ? '.pg-index' : false,
        connectWith: '.persona-gallery-popup .pg-grid',
        distance: 6,
        tolerance: 'pointer',
        cursor: 'grabbing',
        placeholder: 'pg-sort-placeholder',
        forcePlaceholderSize: true,
        start: () => {
            tileDragged = true;
        },
        stop: () => {
            const arrangement = readArrangement(container);

            // The click that ends a drag arrives after this and must not apply the image.
            // Saving waits too, so the grid is not rebuilt while jQuery UI is still tidying up.
            setTimeout(() => {
                tileDragged = false;
                saveArrangement(container, avatarId, arrangement);
            });
        },
    });

    // jQuery UI works out whether items sit side by side from their float or inline
    // display, and a CSS grid has neither, so it would treat the tiles as one column and
    // ignore sideways moves. They wrap in rows, which is what floating means to it.
    const sortable = $(grid).sortable('instance');

    if (sortable) {
        sortable._isFloating = () => true;
    }
}

/**
 * Reads which images are on screen, grid by grid, in the order they are shown.
 * @param {HTMLElement} container
 * @returns {{ group: string|undefined, files: string[] }[]} `group` is undefined in a gallery with no groups.
 */
function readArrangement(container) {
    return [...container.querySelectorAll('.pg-grid')].map(grid => ({
        group: /** @type {HTMLElement} */ (grid).dataset.group,
        files: [...grid.querySelectorAll('.pg-item')].map(tile => /** @type {HTMLElement} */ (tile).dataset.file),
    }));
}

/**
 * Stores the persona's own image order, and the group each image was left in, then
 * redraws the gallery.
 * @param {HTMLElement} container
 * @param {string} avatarId
 * @param {{ group: string|undefined, files: string[] }[]} arrangement
 * @param {string|null} [focusFile] Tile to focus afterwards, when moved by keyboard.
 */
async function saveArrangement(container, avatarId, arrangement, focusFile = null) {
    const meta = getMeta(avatarId);
    const full = (getCachedGallery(avatarId) ?? []).map(image => image.file);

    for (const { group, files } of arrangement) {
        if (group === undefined) {
            continue;
        }

        for (const file of files) {
            if (group && meta.groups.includes(group)) {
                meta.groupOf[file] = group;
            } else {
                delete meta.groupOf[file];
            }
        }
    }

    meta.order = mergeOrder(full, arrangement.flatMap(item => item.files));
    saveSettingsDebounced();

    if (activeGallery?.container !== container) {
        return;
    }

    await renderGallery(container, avatarId);

    if (focusFile) {
        /** @type {HTMLElement|null} */ (container.querySelector(`.pg-item[data-file="${CSS.escape(focusFile)}"]`))?.focus();
    }
}

/* -------------------------------------------------------------------------- */
/*                              Export and import                             */
/* -------------------------------------------------------------------------- */

/** Marks a file as a Persona Gallery export. */
const EXPORT_TYPE = 'persona-gallery';

/** Format version written into exports. Imports refuse anything newer. */
const EXPORT_VERSION = 1;

/**
 * Saves a persona's whole gallery as one JSON file: every image, with its label,
 * description, the order and the default and character pins. Chat pins and the image
 * each message keeps live in the chat files, so they travel with those instead.
 * @param {string} avatarId
 */
async function exportGallery(avatarId) {
    const images = await listGallery(avatarId, { fresh: true });

    if (!images) {
        toastr.error(t`Could not read this persona's gallery.`);
        return;
    }

    if (!images.length) {
        toastr.info(t`This gallery has no images to export.`);
        return;
    }

    const meta = getMeta(avatarId);
    const files = new Set(images.map(image => image.file));
    const pending = toastr.info(t`Packing ${images.length} images…`, '', { timeOut: 0, extendedTimeOut: 0 });

    try {
        const entries = [];

        for (const image of images) {
            const response = await fetch(image.url, { cache: 'no-cache' });

            if (!response.ok) {
                throw new Error(t`Could not read ${image.label || image.file}.`);
            }

            entries.push({
                file: image.file,
                label: meta.labels[image.file] || null,
                description: meta.descriptions[image.file] ?? null,
                group: image.group || null,
                favorite: !!image.favorite,
                data: await getBase64Async(await response.blob()),
            });
        }

        const bundle = {
            type: EXPORT_TYPE,
            version: EXPORT_VERSION,
            exportedAt: new Date().toISOString(),
            persona: personaName(avatarId),
            active: files.has(meta.active) ? meta.active : null,
            fallback: files.has(meta.fallback) ? meta.fallback : null,
            locks: Object.fromEntries(Object.entries(meta.locks).filter(([, file]) => files.has(file))),
            order: Array.isArray(meta.order) && meta.order.length ? images.map(image => image.file) : null,
            groups: [...meta.groups],
            images: entries,
        };

        download(JSON.stringify(bundle), `${personaName(avatarId)} - Persona Gallery.json`, 'application/json');
        toastr.success(images.length === 1 ? t`Exported 1 image.` : t`Exported ${images.length} images.`);
    } catch (error) {
        console.error('[Persona Gallery] Export failed', error);
        toastr.error(String(error?.message || error), t`Could not export the gallery`);
    } finally {
        toastr.clear(pending);
    }
}

/**
 * Reads an export back into a persona's gallery. Images keep their file names, so the
 * images that chat messages keep still match after a move, unless that name is already
 * taken by a different picture. One already here under the same name, byte for byte, is
 * not added twice, so importing the same file again only refreshes labels and
 * descriptions. Pins only fill in what this gallery has not set itself.
 * @param {string} avatarId
 * @returns {Promise<boolean>} Whether anything changed.
 */
async function importGallery(avatarId) {
    const [file] = await pickFiles({ accept: '.json,application/json', multiple: false });

    if (!file) {
        return false;
    }

    let bundle;

    try {
        bundle = JSON.parse(await file.text());
    } catch {
        bundle = null;
    }

    if (bundle?.type !== EXPORT_TYPE || !Array.isArray(bundle.images)) {
        toastr.error(t`That file is not a Persona Gallery export.`);
        return false;
    }

    if (Number(bundle.version) > EXPORT_VERSION) {
        toastr.error(t`That file was made by a newer version of Persona Gallery. Update the extension first.`);
        return false;
    }

    const count = bundle.images.length;
    const from = typeof bundle.persona === 'string' && bundle.persona ? bundle.persona : t`another persona`;
    const confirmed = await Popup.show.confirm(
        count === 1 ? t`Import 1 image into ${personaName(avatarId)}?` : t`Import ${count} images into ${personaName(avatarId)}?`,
        t`From ${from}'s gallery, with labels, descriptions, the image order and pins. Images already in this gallery stay, and one that is already here is not added twice.`,
    );

    if (confirmed !== POPUP_RESULT.AFFIRMATIVE) {
        return false;
    }

    const before = await listGallery(avatarId, { fresh: true });

    if (!before) {
        toastr.error(t`Could not read this persona's gallery.`);
        return false;
    }

    // By lower case, since Windows treats names that differ only in case as the same file.
    const taken = new Map(before.map(image => [image.file.toLowerCase(), image]));
    const folder = rawFolderName(avatarId);
    /** @type {Map<string, string>} File name in the export to file name in this gallery. */
    const names = new Map();
    let added = 0;
    let present = 0;
    let failed = 0;

    const pending = toastr.info(t`Importing ${count} images…`, '', { timeOut: 0, extendedTimeOut: 0 });

    try {
        for (const entry of bundle.images) {
            const match = /^data:image\/[\w.+-]+;base64,(.+)$/s.exec(String(entry?.data ?? ''));
            // Only the last path segment, so a crafted name cannot reach outside the folder.
            const name = String(entry?.file ?? '').split(/[\\/]/).pop();
            const extension = name.split('.').pop().toLowerCase();
            const stem = name.replace(/\.[^.]+$/, '').replace(/[^\w\- ]+/g, '').slice(0, 60) || 'image';

            if (!match || !ALLOWED_EXTENSIONS.includes(extension)) {
                failed++;
                continue;
            }

            try {
                const base64 = match[1];
                const existing = taken.get(`${stem}.${extension}`.toLowerCase());

                if (existing && await sameImage(existing.url, base64)) {
                    names.set(entry.file, existing.file);
                    present++;
                    continue;
                }

                const unique = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
                const path = await saveBase64AsFile(base64, folder, existing ? `${stem}-${unique}` : stem, extension);
                const savedName = String(path).split('/').pop();

                names.set(entry.file, savedName);
                taken.set(savedName.toLowerCase(), { file: savedName, url: `user/images/${await resolveFolderName(avatarId)}/${savedName}`, label: '' });
                added++;
            } catch (error) {
                console.error('[Persona Gallery] Could not import', name, error);
                failed++;
            }
        }
    } finally {
        toastr.clear(pending);
        galleryListings.delete(avatarId);
    }

    // The persona may have been deleted while files were being written; don't revive it.
    const meta = getSettings().meta[avatarId];

    if (meta && names.size) {
        applyImportedMeta(meta, bundle, names, before.map(image => image.file));
        saveSettingsDebounced();

        // The applied image may have just gained text that replaces the persona description.
        syncPersonaDescription(avatarId, { announce: true });
    }

    const parts = [];

    if (added) {
        parts.push(added === 1 ? t`Added 1 image.` : t`Added ${added} images.`);
    }

    if (present) {
        parts.push(present === 1 ? t`1 was already here.` : t`${present} were already here.`);
    }

    if (failed) {
        parts.push(failed === 1 ? t`1 could not be read.` : t`${failed} could not be read.`);
    }

    (failed ? toastr.warning : toastr.success)(parts.join(' ') || t`Nothing to import.`);
    return names.size > 0;
}

/**
 * Copies an export's labels, descriptions, order and pins onto the imported files.
 * @param {object} meta The persona's gallery record.
 * @param {object} bundle The parsed export.
 * @param {Map<string, string>} names File name in the export to file name in this gallery.
 * @param {string[]} before This gallery's files before the import, in its own order.
 */
function applyImportedMeta(meta, bundle, names, before) {
    const mapped = file => (typeof file === 'string' && names.get(file)) || null;

    for (const entry of bundle.images) {
        const file = mapped(entry?.file);

        if (!file) {
            continue;
        }

        if (typeof entry.label === 'string' && entry.label.trim()) {
            meta.labels[file] = entry.label.trim();
        }

        const description = entry.description;

        if (typeof description?.text === 'string' && description.text.trim()) {
            meta.descriptions[file] = {
                text: description.text.trim(),
                model: typeof description.model === 'string' ? description.model : '',
                at: Number(description.at) || Date.now(),
                ...(description.edited ? { edited: true } : {}),
                ...(description.replaces ? { replaces: true } : {}),
            };
        }
    }

    // Groups come across by name, in the export's order, after any this gallery already has.
    // An image that is already in a group here stays in it.
    const groupNames = [
        ...(Array.isArray(bundle.groups) ? bundle.groups : []),
        ...bundle.images.map(entry => entry?.group),
    ].filter(name => typeof name === 'string' && name.trim()).map(name => name.trim().slice(0, 40));

    for (const name of groupNames) {
        if (!findGroup(meta, name)) {
            meta.groups.push(name);
        }
    }

    for (const entry of bundle.images) {
        const file = mapped(entry?.file);

        if (!file) {
            continue;
        }

        const group = typeof entry.group === 'string' ? findGroup(meta, entry.group.slice(0, 40)) : null;

        if (group && !meta.groupOf[file]) {
            meta.groupOf[file] = group;
        }

        if (entry.favorite && !meta.favorites.includes(file)) {
            meta.favorites.push(file);
        }
    }

    // Pins fill gaps only, so this gallery's own choices win.
    meta.fallback ??= mapped(bundle.fallback);

    if (bundle.locks && typeof bundle.locks === 'object') {
        for (const [key, file] of Object.entries(bundle.locks)) {
            if (!meta.locks[key] && mapped(file)) {
                meta.locks[key] = mapped(file);
            }
        }
    }

    // A gallery that was empty takes the export's order; one that had images keeps its
    // own and gains the new ones after it, in the export's order.
    const exportOrder = (Array.isArray(bundle.order) ? bundle.order : bundle.images.map(entry => entry?.file))
        .map(mapped)
        .filter(Boolean);
    const hadOwnImages = before.some(file => ![...names.values()].includes(file));

    if (Array.isArray(bundle.order) || Array.isArray(meta.order)) {
        meta.order = hadOwnImages
            ? [...before, ...exportOrder.filter(file => !before.includes(file))]
            : [...exportOrder, ...before.filter(file => !exportOrder.includes(file))];
    }
}

/**
 * Whether a gallery file holds exactly the given image data.
 * @param {string} url
 * @param {string} base64
 */
async function sameImage(url, base64) {
    try {
        const response = await fetch(url, { cache: 'no-cache' });

        if (!response.ok) {
            return false;
        }

        const dataUrl = await getBase64Async(await response.blob());
        return dataUrl.slice(dataUrl.indexOf(',') + 1) === base64;
    } catch {
        return false;
    }
}

/* -------------------------------------------------------------------------- */
/*                             Sending to the model                           */
/* -------------------------------------------------------------------------- */

/**
 * Reads a gallery image and returns it as a data URL, shrunk to a sane size.
 * Reference images ride along with every request, so a full resolution portrait
 * would be paid for on every turn.
 * @param {string} url Gallery path, relative to the user data root.
 * @returns {Promise<string|null>}
 */
async function encodeForPrompt(url) {
    if (encodedImages.has(url)) {
        return encodedImages.get(url);
    }

    try {
        const response = await fetch(url, { cache: 'force-cache' });

        if (!response.ok) {
            throw new Error(`Could not read ${url}`);
        }

        const bitmap = await createImageBitmap(await response.blob());
        const maxEdge = Math.max(64, Number(getSettings().injectMaxEdge) || 1024);
        const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));

        const canvas = document.createElement('canvas');
        canvas.width = Math.round(bitmap.width * scale);
        canvas.height = Math.round(bitmap.height * scale);
        canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        bitmap.close();

        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);

        // Keep the cache from growing without bound across many personas.
        if (encodedImages.size > 32) {
            encodedImages.delete(encodedImages.keys().next().value);
        }

        encodedImages.set(url, dataUrl);
        return dataUrl;
    } catch (error) {
        console.error('[Persona Gallery] Could not encode an image for the prompt', error);
        return null;
    }
}

/**
 * Whether descriptions are what this extension sends right now.
 * Off whenever sending is off, so the toggle alone never changes anything.
 */
function isDescriptionMode() {
    const settings = getSettings();
    return settings.injectMode !== 'off' && !!settings.injectAsDescription;
}

/**
 * Says why images cannot be described yet, or returns null when they can.
 *
 * The Image Captioning extension fills in OpenAI and a default model on load whether or
 * not anyone has looked at its panel, so a set API and model prove nothing. Its source
 * only reads 'multimodal' once someone has picked Multimodal there, and that is the one
 * sign the vision model was chosen on purpose rather than left at a default.
 * @returns {string|null}
 */
function getDescribeSetupProblem() {
    const caption = extension_settings.caption;

    if (caption?.source !== 'multimodal' || !caption.multimodal_api || !caption.multimodal_model) {
        return t`Set Extensions → Image Captioning → Source to Multimodal and choose a vision model there first.`;
    }

    return null;
}

/**
 * Asks the Image Captioning extension's vision model to describe a gallery image, and
 * stores the text so the image is only paid for once.
 * @param {string} avatarId
 * @param {GalleryImage} image
 * @param {object} [options]
 * @param {boolean} [options.force=false] Describe it again even if a description is stored.
 * @returns {Promise<string>} The description.
 * @throws {Error} When captioning is not set up or the vision model fails.
 */
async function describeImage(avatarId, image, { force = false } = {}) {
    const stored = getSettings().meta[avatarId]?.descriptions?.[image.file];

    if (stored?.text && !force) {
        return stored.text;
    }

    // A forced re-describe that lands on a pending one gets that result, which is just as new.
    if (describesInFlight.has(image.url)) {
        return describesInFlight.get(image.url);
    }

    const job = (async () => {
        const problem = getDescribeSetupProblem();

        if (problem) {
            throw new Error(problem);
        }

        const dataUrl = await encodeForPrompt(image.url);

        if (!dataUrl) {
            throw new Error(t`Could not read ${image.label || image.file}.`);
        }

        // Read before the call, so the record names the model that actually wrote the text.
        const caption = extension_settings.caption;
        const model = `${caption.multimodal_api}/${caption.multimodal_model}`;
        const prompt = String(getSettings().describePrompt || '').trim() || DEFAULT_DESCRIBE_PROMPT;
        const text = String(await getMultimodalCaption(dataUrl, prompt) ?? '').trim();

        if (!text) {
            throw new Error(t`The vision model returned an empty description.`);
        }

        // Read the record without getMeta: if the persona was deleted while the model was
        // working, getMeta would bring its metadata back. A file deleted in the meantime
        // leaves an orphan here, which the next fresh listing clears like any other.
        const meta = getSettings().meta[avatarId];

        if (meta) {
            meta.descriptions ??= {};
            // Describing again keeps the image's choice to replace the persona description.
            const replaces = !!meta.descriptions[image.file]?.replaces;
            meta.descriptions[image.file] = { text, model, at: Date.now(), ...(replaces ? { replaces: true } : {}) };
            saveSettingsDebounced();

            if (replaces) {
                syncPersonaDescription(avatarId, { announce: true });
            }
        }

        return text;
    })();

    describesInFlight.set(image.url, job);

    try {
        return await job;
    } finally {
        describesInFlight.delete(image.url);
    }
}

/**
 * Runs a task over items with a few at a time in flight, so describing a large gallery
 * does not fire every vision request at once and trip a provider's rate limit.
 * @template T
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<void>} task
 */
async function runLimited(items, limit, task) {
    const queue = [...items];
    const worker = async () => {
        while (queue.length) {
            await task(queue.shift());
        }
    };

    await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
}

/**
 * Which images this turn should carry.
 * @param {string} avatarId
 * @returns {Promise<GalleryImage[]>}
 */
async function getImagesToSend(avatarId) {
    return pickImagesToSend(avatarId, await listGallery(avatarId));
}

/**
 * Picks this turn's images out of a gallery listing, by the send setting.
 * @param {string} avatarId
 * @param {GalleryImage[]|null} images
 * @returns {GalleryImage[]}
 */
function pickImagesToSend(avatarId, images) {
    const settings = getSettings();

    if (!images?.length) {
        return [];
    }

    if (settings.injectMode === 'all') {
        return images.slice(0, Math.max(1, Number(settings.injectMax) || 1));
    }

    const meta = getMeta(avatarId);
    return [images.find(image => image.file === meta.active) ?? images[0]];
}

/**
 * Attaches the persona's images to the outgoing prompt so a vision model can see them.
 * SillyTavern hands us the finished message array and sends whatever we leave behind.
 * @param {{ chat: object[], dryRun: boolean }} eventData
 */
async function onPromptReady(eventData) {
    const settings = getSettings();

    if (settings.injectMode === 'off' || !Array.isArray(eventData?.chat)) {
        return;
    }

    // Only Chat Completion carries image parts; text completion has nowhere to put them.
    if (main_api !== 'openai') {
        return;
    }

    if (currentGenerationType === 'quiet') {
        console.debug('[Persona Gallery] Skipping reference images for a background prompt.');
        return;
    }

    const describe = settings.injectAsDescription;

    // Description mode sends only text, so the model needs no vision support.
    if (!describe && !isImageInliningSupported() && !warnedAboutVision) {
        warnedAboutVision = true;
        console.warn('[Persona Gallery] Sending persona images, but SillyTavern does not list this model as vision capable. Turn image sending off if the API rejects the request.');
    }

    const avatarId = user_avatar;

    if (!avatarId) {
        return;
    }

    if (describe && renderedLook && promptIncludes(eventData.chat, renderedLook)) {
        console.debug(`[Persona Gallery] Image descriptions went out through {{${LOOK_MACRO}}}.`);
        return;
    }

    const images = await getImagesToSend(avatarId);

    if (!images.length) {
        return;
    }

    // The last user turn is the one position every vision API accepts images in.
    const target = [...eventData.chat].reverse().find(message => message.role === 'user')
        ?? eventData.chat[eventData.chat.length - 1];

    if (!target) {
        return;
    }

    if (describe) {
        await appendDescriptions(target, images, avatarId, !!eventData.dryRun);
        return;
    }

    if (typeof target.content === 'string') {
        target.content = target.content ? [{ type: 'text', text: target.content }] : [];
    }

    if (!Array.isArray(target.content)) {
        return;
    }

    const quality = oai_settings?.inline_image_quality || 'auto';
    const name = personaName(avatarId);
    let sent = 0;

    for (const image of images) {
        const dataUrl = await encodeForPrompt(image.url);

        if (!dataUrl) {
            continue;
        }

        const caption = image.label ? `${name}, ${image.label}` : name;
        target.content.push({ type: 'text', text: `[Reference image of ${caption}]` });
        target.content.push({ type: 'image_url', image_url: { url: dataUrl, detail: quality } });
        sent++;
    }

    if (sent) {
        console.debug(`[Persona Gallery] Sent ${sent} reference image(s) for ${name}.`);
    }
}

/**
 * Adds the stored descriptions of the given images to a message, describing any that
 * have none yet. Images that end up without a description are left out entirely: the
 * model in this mode is likely text-only, so falling back to the image would break it.
 * @param {{ content: string|object[] }} target The message to add to.
 * @param {GalleryImage[]} images
 * @param {string} avatarId
 * @param {boolean} dryRun Token counts and previews: use stored text, never pay for new text.
 */
async function appendDescriptions(target, images, avatarId, dryRun) {
    const texts = await collectDescriptions(images, avatarId, dryRun);
    const text = formatDescriptions(avatarId, images, texts);

    if (!text) {
        return;
    }

    // A string stays a string, so the request keeps the shape it would have without this
    // extension. Some text-only providers handle the parts array badly.
    if (typeof target.content === 'string') {
        target.content = target.content ? `${target.content}\n\n${text}` : text;
    } else if (Array.isArray(target.content)) {
        target.content.push({ type: 'text', text });
    } else {
        return;
    }

    console.debug(`[Persona Gallery] Sent ${texts.filter(Boolean).length} image description(s) for ${personaName(avatarId)}.`);
}

/**
 * Finds the stored description of each image, describing any that have none yet.
 * @param {GalleryImage[]} images
 * @param {string} avatarId
 * @param {boolean} dryRun Use stored text only, never pay for new text.
 * @returns {Promise<(string|null)[]>} One entry per image, null where there is no description.
 */
async function collectDescriptions(images, avatarId, dryRun) {
    const descriptions = getMeta(avatarId).descriptions;

    // In parallel, so the whole-gallery mode waits for the slowest image rather than the sum.
    return await Promise.all(images.map(async image => {
        // Text that replaces the persona description is already in the prompt as that.
        if (descriptions[image.file]?.replaces) {
            return null;
        }

        const stored = descriptions[image.file]?.text;

        if (stored || dryRun) {
            return stored || null;
        }

        try {
            return await describeImage(avatarId, image);
        } catch (error) {
            console.warn('[Persona Gallery] Could not describe an image, so it was left out of the prompt.', error);

            if (!warnedAboutDescriptions) {
                warnedAboutDescriptions = true;
                toastr.warning(String(error?.message || error), t`Persona Gallery could not describe an image`);
            }

            return null;
        }
    }));
}

/**
 * The text that stands in for the images: one labelled line per described image.
 * @param {string} avatarId
 * @param {GalleryImage[]} images
 * @param {(string|null)[]} texts One per image, null to leave that image out.
 * @returns {string} Empty when no image has a description.
 */
function formatDescriptions(avatarId, images, texts) {
    const name = personaName(avatarId);

    return images
        .map((image, index) => {
            if (!texts[index]) {
                return null;
            }

            const caption = image.label ? `${name}, ${image.label}` : name;
            return `[Reference image of ${caption}: ${texts[index]}]`;
        })
        .filter(Boolean)
        .join('\n\n');
}

/**
 * Whether a finished prompt contains some text anywhere. Whitespace is compared loosely,
 * because SillyTavern can collapse blank lines and trim prompts on the way.
 * @param {object[]} messages
 * @param {string} text
 */
function promptIncludes(messages, text) {
    const squash = value => String(value).replace(/\s+/g, ' ').trim();
    const needle = squash(text);

    return messages.some(message => {
        const content = Array.isArray(message?.content)
            ? message.content.filter(part => part?.type === 'text').map(part => part.text).join(' ')
            : message?.content;

        return typeof content === 'string' && squash(content).includes(needle);
    });
}

/**
 * Renders the look macro: the stored descriptions of the images this turn would send, or
 * of the applied image when sending is off. It works whatever the send setting, because
 * writing the macro somewhere is already the request. Macros cannot wait, so this reads
 * the cached listing and stored text only; the generation hook fills both in beforehand.
 * @returns {string}
 */
function renderLook() {
    const avatarId = user_avatar;

    if (!avatarId) {
        return '';
    }

    const images = pickImagesToSend(avatarId, getCachedGallery(avatarId));
    const descriptions = images.length ? getMeta(avatarId).descriptions : {};
    // Text that replaces the persona description is already in the prompt as that.
    const texts = images.map(image => (descriptions[image.file]?.replaces ? null : descriptions[image.file]?.text) || null);
    const text = formatDescriptions(avatarId, images, texts);

    renderedLook = text || null;
    return text;
}

/** Whether the current persona's description asks for the look macro. */
function personaUsesLook() {
    return new RegExp(`\\{\\{\\s*${LOOK_MACRO}\\s*\\}\\}`, 'i').test(power_user.persona_description || '');
}

/**
 * Gets descriptions ready before the prompt is built, since the look macro renders while
 * it is being built and cannot wait on a vision model.
 * @param {string} type
 * @param {object} _options
 * @param {boolean} dryRun
 */
async function onGenerationStarted(type, _options, dryRun) {
    currentGenerationType = type;
    renderedLook = null;

    const avatarId = user_avatar;

    // Only personas that have a gallery; getMeta would start a record for any other.
    if (!avatarId || !getSettings().meta[avatarId]) {
        return;
    }

    try {
        // Listed for every generation, dry runs too, so the macro sees the same images a
        // real send would. The listing is cached, so this asks the server once per persona.
        const images = await getImagesToSend(avatarId);

        // New descriptions are only paid for in description mode. Text completion sends
        // them only through the macro, so without it there is nothing to pay for.
        if (!isDescriptionMode() || dryRun || type === 'quiet' || !images.length || (main_api !== 'openai' && !personaUsesLook())) {
            return;
        }

        await collectDescriptions(images, avatarId, false);
    } catch (error) {
        console.error('[Persona Gallery] Could not prepare image descriptions', error);
    }
}

/**
 * Registers the look macro with whichever macro engine SillyTavern is running. Read from
 * the context rather than imported, so older versions without the new engine still load.
 */
function registerLookMacro() {
    const { macros, registerMacro } = SillyTavern.getContext();
    const description = 'Persona Gallery descriptions of the applied image, or of every image being sent. Write them from the gallery.';

    if (power_user.experimental_macro_engine && macros?.register) {
        macros.register(LOOK_MACRO, {
            category: macros.category?.CHARACTER ?? 'character',
            description,
            handler: () => renderLook(),
        });
    } else if (typeof registerMacro === 'function') {
        registerMacro(LOOK_MACRO, () => renderLook(), description);
    }
}

/* -------------------------------------------------------------------------- */
/*                              Chat bar switcher                             */
/* -------------------------------------------------------------------------- */

/**
 * Adds a button beside the message box that switches the persona's image from inside
 * the chat, so the persona drawer never has to be opened.
 */
function addSwitcherButton() {
    if (document.getElementById('personaGallerySwitcher')) {
        return;
    }

    const form = document.getElementById('leftSendForm');

    if (!form) {
        return;
    }

    const button = document.createElement('div');
    button.id = 'personaGallerySwitcher';
    button.className = 'fa-solid fa-images interactable';
    button.tabIndex = 0;
    button.title = t`Switch persona image\n\nShift-click for the next image`;
    button.setAttribute('role', 'button');
    button.setAttribute('aria-label', t`Switch persona image`);
    button.setAttribute('aria-haspopup', 'menu');
    button.setAttribute('aria-expanded', 'false');

    button.addEventListener('click', async event => {
        if (event.shiftKey) {
            closeSwitcher();
            await cycleImage(user_avatar, 1);
            return;
        }

        if (switcherPopper) {
            closeSwitcher();
            return;
        }

        await openSwitcher();
    });

    form.appendChild(button);
}

/**
 * Opens a small menu of the current persona's images above the chat bar button.
 */
async function openSwitcher() {
    const button = document.getElementById('personaGallerySwitcher');
    const avatarId = user_avatar;

    if (!button || switcherOpening) {
        return;
    }

    if (!avatarId) {
        toastr.warning(t`Select a persona first.`);
        return;
    }

    switcherOpening = true;

    try {
        const images = await listGallery(avatarId);

        if (!images) {
            toastr.error(t`Could not read this persona's gallery.`);
            return;
        }

        const meta = getMeta(avatarId);
        const menu = document.createElement('div');
        menu.id = 'personaGallerySwitcherMenu';

        // Once any image is starred the menu shows only those, so a large gallery stays
        // a short list here. The three dots still open all of it.
        const starred = images.filter(image => image.favorite);
        const shown = starred.length ? starred : images;
        ensureThumbs(avatarId, shown);

        const list = document.createElement('ul');
        list.className = 'list-group';
        list.setAttribute('role', 'menu');
        list.setAttribute('aria-label', t`Images for ${personaName(avatarId)}`);

        for (const image of shown) {
            const name = image.label || image.file;
            const item = document.createElement('li');
            item.className = 'list-group-item interactable';
            item.tabIndex = 0;
            item.title = name;
            item.setAttribute('role', 'menuitem');
            item.setAttribute('aria-label', t`Use ${name}`);
            item.classList.toggle('pg-switcher-active', meta.active === image.file);

            const img = document.createElement('img');
            img.src = image.thumb || image.url;
            img.loading = 'lazy';
            img.alt = name;
            item.appendChild(img);

            item.addEventListener('click', async () => {
                closeSwitcher();

                // Clicking the image already in use would rewrite the avatar for nothing.
                if (getMeta(avatarId).active !== image.file) {
                    await applyImage(avatarId, image);
                }
            });

            list.appendChild(item);
        }

        const more = document.createElement('li');
        more.className = 'list-group-item interactable pg-switcher-more fa-solid fa-ellipsis';
        more.tabIndex = 0;
        more.title = !images.length
            ? t`No images yet. Open the gallery to add some.`
            : starred.length && starred.length < images.length
                ? t`Open the full gallery (${images.length} images; this menu shows the starred ones)`
                : t`Open the full gallery`;
        more.setAttribute('role', 'menuitem');
        more.setAttribute('aria-label', t`Open the full gallery`);
        more.addEventListener('click', async () => {
            closeSwitcher();
            await openGallery(avatarId);
        });
        list.appendChild(more);

        menu.appendChild(list);
        document.body.appendChild(menu);

        switcherPopper = Popper.createPopper(button, menu, { placement: 'top-start' });
        button.setAttribute('aria-expanded', 'true');
    } finally {
        switcherOpening = false;
    }
}

/**
 * Closes the chat bar menu if it is open.
 */
function closeSwitcher() {
    switcherPopper?.destroy();
    switcherPopper = null;
    document.getElementById('personaGallerySwitcherMenu')?.remove();
    document.getElementById('personaGallerySwitcher')?.setAttribute('aria-expanded', 'false');
}

/**
 * Closes the menu on a click elsewhere or on Escape, the way SillyTavern's own menus behave.
 */
function watchSwitcherDismissal() {
    document.addEventListener('pointerdown', event => {
        if (!switcherPopper) {
            return;
        }

        const target = /** @type {Element} */ (event.target);

        if (!target.closest?.('#personaGallerySwitcherMenu, #personaGallerySwitcher')) {
            closeSwitcher();
        }
    }, true);

    document.addEventListener('keydown', event => {
        if (switcherPopper && event.key === 'Escape') {
            closeSwitcher();
            document.getElementById('personaGallerySwitcher')?.focus();
        }
    });
}

/* -------------------------------------------------------------------------- */
/*                              Slash commands                                */
/* -------------------------------------------------------------------------- */

function registerSlashCommands() {
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'persona-gallery',
        callback: async () => {
            await openGallery(user_avatar);
            return '';
        },
        helpString: 'Opens the image gallery for the current persona.',
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'persona-image',
        callback: async (_args, value) => {
            const avatarId = user_avatar;
            const query = String(value ?? '').trim();

            if (!query) {
                const images = await listGallery(avatarId);

                if (!images) {
                    toastr.error(t`Could not read this persona's gallery.`);
                    return '';
                }

                return images.map((image, index) => `${index + 1}. ${image.label || image.file}`).join('\n');
            }

            if (query === 'next' || query === 'prev') {
                const image = await cycleImage(avatarId, query === 'next' ? 1 : -1);
                return image ? (image.label || image.file) : '';
            }

            const images = await listGallery(avatarId);

            if (!images) {
                toastr.error(t`Could not read this persona's gallery.`);
                return '';
            }

            const image = findImage(images, query);

            if (!image) {
                toastr.warning(t`No gallery image matches ${query}.`);
                return '';
            }

            const applied = await applyImage(avatarId, image);
            return applied ? (image.label || image.file) : '';
        },
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'label, file name, 1-based index, "next", or "prev". Omit to list the gallery.',
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: false,
                enumProvider: () => {
                    const meta = getSettings().meta[user_avatar];
                    const labels = Object.values(meta?.labels ?? {});
                    return ['next', 'prev', ...labels].map(label =>
                        new SlashCommandEnumValue(String(label), null, enumTypes.name));
                },
            }),
        ],
        helpString: `
            <div>
                Switches the current persona's avatar to one of its gallery images.
            </div>
            <div>
                <strong>Examples:</strong>
                <ul>
                    <li><pre><code>/persona-image</code></pre> lists the gallery</li>
                    <li><pre><code>/persona-image next</code></pre> moves to the next image</li>
                    <li><pre><code>/persona-image Winter coat</code></pre> switches by label</li>
                    <li><pre><code>/persona-image 2</code></pre> switches by position</li>
                </ul>
            </div>
        `,
        returns: 'the label of the image that was applied',
    }));
}

/* -------------------------------------------------------------------------- */
/*                                    Init                                    */
/* -------------------------------------------------------------------------- */

function addToolbarButton() {
    if (document.getElementById('persona_gallery_button')) {
        return;
    }

    const block = document.querySelector('.persona_controls_buttons_block');

    if (!block) {
        return;
    }

    const button = document.createElement('div');
    button.id = 'persona_gallery_button';
    button.className = 'menu_button fa-solid fa-images';
    button.title = t`Persona Gallery\n\nClick to open\nShift-click for the next image`;
    button.setAttribute('role', 'button');
    button.setAttribute('aria-label', t`Persona Gallery`);

    button.addEventListener('click', async event => {
        if (event.shiftKey) {
            await cycleImage(user_avatar, 1);
            return;
        }

        await openGallery(user_avatar);
    });

    const anchor = document.getElementById('persona_set_image_button');

    if (anchor) {
        anchor.after(button);
    } else {
        block.appendChild(button);
    }
}

function addSettingsPanel() {
    const settings = getSettings();

    const html = `
    <div class="persona-gallery-settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Persona Gallery</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label class="checkbox_label" for="pg_auto_import">
                    <input id="pg_auto_import" type="checkbox">
                    <span>Save the existing avatar into a new gallery</span>
                </label>
                <label class="checkbox_label" for="pg_confirm_delete">
                    <input id="pg_confirm_delete" type="checkbox">
                    <span>Confirm before deleting a gallery image</span>
                </label>
                <label class="checkbox_label" for="pg_message_images" title="Each message you send keeps showing the image your persona had then. Set it for older messages from the images button in a message's actions menu.">
                    <input id="pg_message_images" type="checkbox">
                    <span>Messages keep the image they were sent with</span>
                </label>
                <label for="pg_sort_order">Gallery order</label>
                <select id="pg_sort_order" class="text_pole">
                    <option value="asc">Oldest first</option>
                    <option value="desc">Newest first</option>
                </select>
                <div class="opacity50p">
                    Dragging images in a gallery gives that persona its own order, which wins over this.
                </div>
                <label for="pg_inject_mode">Send images to the model</label>
                <select id="pg_inject_mode" class="text_pole">
                    <option value="off">Do not send</option>
                    <option value="active">The image currently applied</option>
                    <option value="all">The whole gallery</option>
                </select>
                <label class="checkbox_label" for="pg_inject_describe" id="pg_inject_describe_row">
                    <input id="pg_inject_describe" type="checkbox">
                    <span>Describe images instead of sending them</span>
                </label>
                <div id="pg_describe_options">
                    <div class="opacity50p">
                        Uses the vision model set in Extensions → Image Captioning, with its Source
                        set to Multimodal. Each image is described once, and the text is sent on
                        every request. Read, edit or redo a description from the gallery.
                    </div>
                    <div class="opacity50p marginTop10">
                        The text goes on your latest message. To send it somewhere else, put
                        <code>{{galleryLook}}</code> in your persona description, or anywhere else
                        in the prompt.
                    </div>
                    <label for="pg_describe_prompt">Description prompt</label>
                    <textarea id="pg_describe_prompt" class="text_pole textarea_compact" rows="5"></textarea>
                    <div class="opacity50p">
                        Leave empty for the default. A new prompt is used for new descriptions only.
                    </div>
                </div>
                <label for="pg_inject_max">Most images to send at once</label>
                <input id="pg_inject_max" class="text_pole" type="number" min="1" max="20" step="1">
                <label for="pg_inject_edge">Longest edge of a sent image, in pixels</label>
                <input id="pg_inject_edge" class="text_pole" type="number" min="256" max="4096" step="64">
                <div id="pg_inject_vision_hint" class="opacity50p marginTop10">
                    Sending needs a Chat Completion API and a model that accepts images. Each
                    one is shrunk and attached to your latest message, labelled with its gallery
                    name, on every request.
                </div>
                <div class="opacity50p marginTop10">
                    Each image in the gallery has a description button for writing one by hand
                    or asking a vision model. Put <code>{{galleryLook}}</code> in a persona
                    description to send the applied image's description there, whatever is
                    picked above.
                </div>
                <div class="opacity50p marginTop10">
                    Images are stored in the user data folder, under
                    <code>user/images/persona-gallery-&lt;persona&gt;</code>.
                </div>
            </div>
        </div>
    </div>`;

    $('#extensions_settings2').append(html);

    const autoImport = /** @type {HTMLInputElement} */ (document.getElementById('pg_auto_import'));
    const confirmDelete = /** @type {HTMLInputElement} */ (document.getElementById('pg_confirm_delete'));
    const messageImages = /** @type {HTMLInputElement} */ (document.getElementById('pg_message_images'));
    const sortOrder = /** @type {HTMLSelectElement} */ (document.getElementById('pg_sort_order'));
    const injectMode = /** @type {HTMLSelectElement} */ (document.getElementById('pg_inject_mode'));
    const injectMax = /** @type {HTMLInputElement} */ (document.getElementById('pg_inject_max'));
    const injectEdge = /** @type {HTMLInputElement} */ (document.getElementById('pg_inject_edge'));
    const injectDescribe = /** @type {HTMLInputElement} */ (document.getElementById('pg_inject_describe'));
    const describeRow = document.getElementById('pg_inject_describe_row');
    const describeOptions = document.getElementById('pg_describe_options');
    const describePrompt = /** @type {HTMLTextAreaElement} */ (document.getElementById('pg_describe_prompt'));
    const visionHint = document.getElementById('pg_inject_vision_hint');

    autoImport.checked = settings.autoImportCurrent;
    confirmDelete.checked = settings.confirmDelete;
    messageImages.checked = !!settings.messageImages;
    sortOrder.value = settings.sortOrder;
    injectMode.value = settings.injectMode;
    injectMax.value = String(settings.injectMax);
    injectEdge.value = String(settings.injectMaxEdge);
    injectDescribe.checked = !!settings.injectAsDescription;
    describePrompt.value = settings.describePrompt;
    describePrompt.placeholder = DEFAULT_DESCRIBE_PROMPT;

    const showControl = (control, visible) => {
        control.classList.toggle('displayNone', !visible);
        control.parentElement.querySelector(`label[for="${control.id}"]`)?.classList.toggle('displayNone', !visible);
    };

    const syncInjectVisibility = () => {
        showControl(injectMax, injectMode.value === 'all');
        // The edge stays visible in description mode: it sizes the image sent to the captioner.
        showControl(injectEdge, injectMode.value !== 'off');
        describeRow.classList.toggle('displayNone', injectMode.value === 'off');
        describeOptions.classList.toggle('displayNone', injectMode.value === 'off' || !injectDescribe.checked);
        visionHint.classList.toggle('displayNone', injectMode.value !== 'off' && injectDescribe.checked);
    };

    syncInjectVisibility();

    injectMode.addEventListener('change', () => {
        getSettings().injectMode = injectMode.value;
        syncInjectVisibility();
        saveSettingsDebounced();
    });

    injectDescribe.addEventListener('change', () => {
        getSettings().injectAsDescription = injectDescribe.checked;
        // A fresh start for the once-per-session warning, now that the user is looking.
        warnedAboutDescriptions = false;
        syncInjectVisibility();
        saveSettingsDebounced();
    });

    describePrompt.addEventListener('input', () => {
        getSettings().describePrompt = describePrompt.value;
        saveSettingsDebounced();
    });

    injectMax.addEventListener('input', () => {
        const value = Number(injectMax.value);
        getSettings().injectMax = Number.isFinite(value) ? Math.min(20, Math.max(1, value)) : 4;
        saveSettingsDebounced();
    });

    injectEdge.addEventListener('input', () => {
        const value = Number(injectEdge.value);
        getSettings().injectMaxEdge = Number.isFinite(value) ? Math.min(4096, Math.max(256, value)) : 1024;
        // Cached encodings were made at the old size.
        encodedImages.clear();
        saveSettingsDebounced();
    });

    autoImport.addEventListener('change', () => {
        getSettings().autoImportCurrent = autoImport.checked;
        saveSettingsDebounced();
    });

    confirmDelete.addEventListener('change', () => {
        getSettings().confirmDelete = confirmDelete.checked;
        saveSettingsDebounced();
    });

    messageImages.addEventListener('change', () => {
        getSettings().messageImages = messageImages.checked;
        document.body.classList.toggle('pg-message-images-off', !messageImages.checked);
        // Records are kept either way; turning this off only stops them showing.
        document.querySelectorAll('#chat .mes').forEach(repaintMessageElement);
        saveSettingsDebounced();
    });

    sortOrder.addEventListener('change', () => {
        getSettings().sortOrder = sortOrder.value;
        galleryListings.clear();
        saveSettingsDebounced();
    });
}

/**
 * SillyTavern's own Change Persona Image button overwrites the avatar file without
 * telling anyone, which would leave that picture outside the gallery and lose it on
 * the next switch. No event is emitted for it, so read the same file it was given.
 */
function watchExternalAvatarChanges() {
    $('#avatar_upload_file').on('change', async function () {
        // Read both synchronously: SillyTavern resets the form once it is finished.
        const avatarId = String($('#avatar_upload_overwrite').val() || '');
        const file = this.files?.[0];

        if (!avatarId || !file) {
            return;
        }

        const [savedName] = await addImages(avatarId, [file]);

        if (savedName) {
            // That file is the avatar now, so the gallery, cycling, pins and the send-to-model
            // option must all treat it as the applied one rather than the previous choice.
            // If the crop dialog is cancelled the avatar keeps its old picture and this record
            // is one step ahead; the next switch or chat load puts it right.
            getMeta(avatarId).active = savedName;
            saveSettingsDebounced();
            syncPersonaDescription(avatarId, { announce: true });
            console.debug('[Persona Gallery] Captured an externally set avatar for', avatarId);
        }

        if (activeGallery?.avatarId === avatarId) {
            await renderGallery(activeGallery.container, avatarId);
        }
    });
}

/**
 * Drops metadata for personas that no longer exist.
 * @param {{ avatarId?: string }} data
 */
function onPersonaDeleted(data) {
    const avatarId = data?.avatarId;

    if (!avatarId) {
        return;
    }

    delete getSettings().meta[avatarId];
    saveSettingsDebounced();
}

jQuery(async () => {
    getSettings();
    addToolbarButton();
    addSwitcherButton();
    watchSwitcherDismissal();
    addSettingsPanel();
    registerSlashCommands();
    registerLookMacro();

    watchExternalAvatarChanges();
    watchAvatarRenders();

    eventSource.on(event_types.PERSONA_DELETED, onPersonaDeleted);

    // The persona panel is rebuilt in some flows, so make sure the button survives.
    eventSource.on(event_types.PERSONA_CHANGED, () => addToolbarButton());
    eventSource.on(event_types.APP_READY, () => addToolbarButton());

    // Opening a chat, or changing persona inside one, can pin a different image.
    eventSource.on(event_types.CHAT_CHANGED, () => applyLockedImage());
    eventSource.on(event_types.PERSONA_CHANGED, () => applyLockedImage());

    // Catches edits made in Persona Management while an image's text replaced the
    // persona description, and anything that drifted while the page was closed.
    eventSource.on(event_types.APP_READY, () => syncPersonaDescription(user_avatar));
    eventSource.on(event_types.PERSONA_CHANGED, () => syncPersonaDescription(user_avatar));

    // Each message keeps the image its persona had when it was sent.
    addMessageButton();
    document.body.classList.toggle('pg-message-images-off', !getSettings().messageImages);
    eventSource.on(event_types.MESSAGE_SENT, onMessageSent);
    eventSource.on(event_types.CHAT_CHANGED, onChatChangedForMessageImages);
    onChatChangedForMessageImages();

    // A menu listing the previous persona's images would switch the wrong one.
    eventSource.on(event_types.CHAT_CHANGED, () => closeSwitcher());
    eventSource.on(event_types.PERSONA_CHANGED, () => closeSwitcher());

    // GENERATION_STARTED fires earlier in the same Generate call with the type, which
    // the prompt-ready event does not carry. Dry runs never reach GENERATION_ENDED, so
    // the type is cleared again at the start of the next call rather than only at the end.
    eventSource.on(event_types.GENERATION_STARTED, onGenerationStarted);
    eventSource.on(event_types.GENERATION_ENDED, () => { currentGenerationType = null; });
    eventSource.on(event_types.GENERATION_STOPPED, () => { currentGenerationType = null; });

    // Add the images before anything else looks at the prompt. Without makeFirst, a
    // lower loading_order extension such as Prompt Inspector reads and displays the
    // prompt before we have touched it, and the images look like they never went out.
    eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, onPromptReady);
    eventSource.makeFirst(event_types.CHAT_COMPLETION_PROMPT_READY, onPromptReady);

    console.log('[Persona Gallery] Ready.');
});
