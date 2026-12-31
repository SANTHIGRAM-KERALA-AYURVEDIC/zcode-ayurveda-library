/**
 * Curation data model.
 *
 * The site's editorial layer lives in pins.json and is managed by humans through
 * the admin UI (/admin). Build-time code reads it; nothing here is auto-generated,
 * which keeps curator authority intact (GOAL Editorial Governance 5.1).
 *
 * A "pin" references a Zotero item by key — it never copies the record, so the
 * citation, abstract and DOI always come from the synced Zotero data.
 */

import raw from './pins.json';

export interface Pin {
  /** Zotero item key this pin points at. */
  key: string;
  /** Curator-supplied headline shown in cards/carousels. */
  headline?: string;
  /** Curator-written impact line (may differ from the Zotero abstract). */
  impact?: string;
  /** Free-form curator note. */
  note?: string;
  pillar?: string;
  /** Editor-uploaded display image (served from R2 via /api/assets). */
  image?: string;
  /** Carousel row this pin belongs to; unset reads as 'editorial'. */
  slot?: string;
  addedBy?: string;
  addedAt?: string;
  updatedAt?: string;
}

export interface Collection {
  id: string;
  title: string;
  description?: string;
  keys: string[];
  updatedAt?: string;
}

export interface CurationData {
  version: number;
  updatedAt: string;
  /** Ordered home-page carousel entries. */
  carousel: Pin[];
  /** Named curated collections ("packages"). */
  collections: Collection[];
  /** Every pinned item, for dedupe and bulk operations. */
  pins: Pin[];
}

const data = raw as CurationData;

export const curation: CurationData = {
  version: data.version ?? 1,
  updatedAt: data.updatedAt ?? new Date(0).toISOString(),
  carousel: data.carousel ?? [],
  collections: data.collections ?? [],
  pins: data.pins ?? [],
};

/** Keys pinned for the home carousel, in display order. */
export const carouselKeys = curation.carousel.map((p) => p.key);

export const pinsByKey = new Map(curation.pins.map((p) => [p.key, p]));

/** Curated collections, newest edit first. */
export const orderedCollections = [...curation.collections].sort((a, b) =>
  (b.updatedAt || '').localeCompare(a.updatedAt || '')
);