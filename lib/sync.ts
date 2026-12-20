import { db, type Document, type Tombstone } from '@/db/dexie';

interface GDriveFileMetadata {
  id: string;
  name: string;
  mimeType: string;
  appProperties?: {
    id?: string;
    updatedAt?: string;
    deviceId?: string;
    revisionId?: string;
    title?: string;
    deletedAt?: string; // set when the note was deleted on some device
  };
  modifiedTime?: string;
}

export class GDriveSyncEngine {
  private accessToken: string;

  constructor(accessToken: string) {
    this.accessToken = accessToken;
  }

  /**
   * Helper to perform Google Drive REST API calls
   */
  private async apiCall(url: string, options: RequestInit = {}) {
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${this.accessToken}`);
    
    const response = await fetch(url, {
      ...options,
      headers,
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`GDrive API Error (${response.status}): ${errorText}`);
    }

    return response;
  }

  /**
   * List files stored in the appDataFolder
   */
  async listFiles(): Promise<GDriveFileMetadata[]> {
    const files: GDriveFileMetadata[] = [];
    let pageToken = '';

    do {
      const params = new URLSearchParams({
        spaces: 'appDataFolder',
        fields: 'nextPageToken, files(id, name, mimeType, appProperties, modifiedTime)',
        pageSize: '1000',
      });
      if (pageToken) params.set('pageToken', pageToken);

      const data = await this.apiCall(`https://www.googleapis.com/drive/v3/files?${params}`).then(res => res.json());
      files.push(...(data.files || []));
      pageToken = data.nextPageToken || '';
    } while (pageToken);

    return files;
  }

  /**
   * Download the text content of a file
   */
  async downloadFileContent(fileId: string): Promise<string> {
    const url = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`;
    const response = await this.apiCall(url);
    return await response.text();
  }

  /**
   * Upload a new file to Google Drive appDataFolder
   */
  async uploadFile(doc: Document): Promise<{ gdriveId: string; version: string }> {
    const metadata = {
      name: `${doc.id}.md`,
      mimeType: 'text/markdown',
      parents: ['appDataFolder'],
      appProperties: {
        id: doc.id,
        updatedAt: String(doc.updatedAt),
        deviceId: doc.deviceId,
        revisionId: doc.revisionId,
        title: encodeURIComponent(doc.title),
      },
    };

    const boundary = 'foo_bar_baz_boundary';
    const delimiter = `\r\n--${boundary}\r\n`;
    const closeDelimiter = `\r\n--${boundary}--`;

    const body = 
      delimiter +
      'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify(metadata) +
      delimiter +
      'Content-Type: text/markdown; charset=UTF-8\r\n\r\n' +
      doc.content +
      closeDelimiter;

    const url = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,version';
    
    const response = await this.apiCall(url, {
      method: 'POST',
      headers: {
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
    });

    const data = await response.json();
    return { gdriveId: data.id, version: String(data.version || '1') };
  }

  /**
   * Update an existing file on Google Drive
   */
  async updateFile(gdriveId: string, doc: Document): Promise<string> {
    const metadata = {
      name: `${doc.id}.md`,
      appProperties: {
        id: doc.id,
        updatedAt: String(doc.updatedAt),
        deviceId: doc.deviceId,
        revisionId: doc.revisionId,
        title: encodeURIComponent(doc.title),
        deletedAt: null, // an edit made after a deletion brings the note back
      },
    };

    const boundary = 'foo_bar_baz_boundary';
    const delimiter = `\r\n--${boundary}\r\n`;
    const closeDelimiter = `\r\n--${boundary}--`;

    const body = 
      delimiter +
      'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify(metadata) +
      delimiter +
      'Content-Type: text/markdown; charset=UTF-8\r\n\r\n' +
      doc.content +
      closeDelimiter;

    const url = `https://www.googleapis.com/upload/drive/v3/files/${gdriveId}?uploadType=multipart&fields=version`;
    
    const response = await this.apiCall(url, {
      method: 'PATCH',
      headers: {
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
    });

    const data = await response.json();
    return String(data.version || '1');
  }

  /**
   * Replace a deleted note's file with an empty marker.
   * The marker stays in Drive so that other devices delete their copy too. If the file just
   * disappeared, they could not tell a deleted note from one that was never uploaded.
   */
  async markFileDeleted(gdriveId: string, deletedAt: number): Promise<void> {
    const metadata = {
      appProperties: { deletedAt: String(deletedAt), updatedAt: String(deletedAt), title: null },
    };
    const boundary = 'foo_bar_baz_boundary';
    const body =
      `\r\n--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}` +
      `\r\n--${boundary}\r\nContent-Type: text/markdown; charset=UTF-8\r\n\r\n` +
      `\r\n--${boundary}--`;

    await this.apiCall(`https://www.googleapis.com/upload/drive/v3/files/${gdriveId}?uploadType=multipart`, {
      method: 'PATCH',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
  }

  /**
   * Run the sync algorithm:
   * Local IndexedDB <-> GDrive AppData. The newest change wins, and a deletion counts as a change.
   */
  async sync(onProgress: (msg: string) => void): Promise<void> {
    onProgress('Fetching Google Drive index...');
    const remoteFiles = await this.listFiles();
    
    onProgress('Loading offline database...');
    const localDocs = await db.documents.toArray();

    // Load deletion tombstones from preferences to identify locally deleted documents
    const tombstones: Tombstone[] = (await db.preferences.get('deleted_document_tombstones'))?.value ?? [];
    const tombstoneMap = new Map<string, Tombstone>();
    for (const t of tombstones) {
      tombstoneMap.set(t.id, t);
    }

    const remoteMap = new Map<string, GDriveFileMetadata>();
    for (const f of remoteFiles) {
      if (f.appProperties?.id) {
        remoteMap.set(f.appProperties.id, f);
      }
    }

    const localMap = new Map<string, Document>();
    for (const d of localDocs) {
      localMap.set(d.id, d);
    }

    // Process all local files (Upload or Update)
    for (const localDoc of localDocs) {
      const remoteFile = remoteMap.get(localDoc.id);

      if (!remoteFile) {
        // Exists locally but not in Drive -> Upload
        onProgress(`Uploading new document: ${localDoc.title}...`);
        try {
          const res = await this.uploadFile(localDoc);
          await db.documents.update(localDoc.id, {
            gdriveId: res.gdriveId,
            gdriveVersion: res.version,
            isSynced: 1,
          });
        } catch (err) {
          console.error(`Failed uploading ${localDoc.title}`, err);
        }
      } else {
        // Exists in both places -> Check timestamps
        const remoteUpdatedAt = Number(remoteFile.appProperties?.updatedAt || '0');
        const localUpdatedAt = localDoc.updatedAt;

        if (remoteFile.appProperties?.deletedAt && remoteUpdatedAt >= localUpdatedAt) {
          // Deleted on another device after the last edit here -> Delete the local copy
          onProgress(`Removing deleted document: ${localDoc.title}...`);
          await db.transaction('rw', db.documents, db.revisions, async () => {
            await db.documents.delete(localDoc.id);
            await db.revisions.where('docId').equals(localDoc.id).delete();
          });
        } else if (localUpdatedAt > remoteUpdatedAt) {
          // Local is newer -> Upload updates
          onProgress(`Saving local updates to Drive: ${localDoc.title}...`);
          try {
            const version = await this.updateFile(remoteFile.id, localDoc);
            await db.documents.update(localDoc.id, {
              gdriveVersion: version,
              isSynced: 1,
            });
          } catch (err) {
            console.error(`Failed updating ${localDoc.title} on Drive`, err);
          }
        } else if (remoteUpdatedAt > localUpdatedAt) {
          // Drive is newer -> Download updates
          onProgress(`Downloading updates from Drive: ${localDoc.title}...`);
          try {
            const content = await this.downloadFileContent(remoteFile.id);
            const title = decodeURIComponent(remoteFile.appProperties?.title || remoteFile.name.replace('.md', ''));
            
            await db.documents.update(localDoc.id, {
              title,
              content,
              updatedAt: remoteUpdatedAt,
              revisionId: remoteFile.appProperties?.revisionId || localDoc.revisionId,
              gdriveVersion: String(remoteFile.modifiedTime || '1'),
              isSynced: 1,
            });
          } catch (err) {
            console.error(`Failed downloading ${localDoc.title} from Drive`, err);
          }
        } else {
          // Identical timestamps -> Mark as synced if not already
          if (localDoc.isSynced === 0) {
            await db.documents.update(localDoc.id, { isSynced: 1 });
          }
        }
      }
    }

    // Process remote files that don't exist locally (Download, or mark as deleted if deleted locally)
    const tombstonesToRemove: string[] = [];
    for (const [id, remoteFile] of remoteMap.entries()) {
      if (!localMap.has(id)) {
        const tombstone = tombstoneMap.get(id);
        const remoteUpdatedAt = Number(remoteFile.appProperties?.updatedAt || '0');

        if (remoteFile.appProperties?.deletedAt) {
          // Already marked as deleted -> Nothing left to do
          tombstonesToRemove.push(id);
        } else if (tombstone && tombstone.deletedAt >= remoteUpdatedAt) {
          const title = decodeURIComponent(remoteFile.appProperties?.title || remoteFile.name.replace('.md', ''));
          onProgress(`Deleting remote file from Drive: ${title}...`);
          try {
            await this.markFileDeleted(remoteFile.id, tombstone.deletedAt);
            tombstonesToRemove.push(id);
          } catch (err) {
            console.error(`Failed deleting ${title} from Drive`, err);
          }
        } else {
          const title = decodeURIComponent(remoteFile.appProperties?.title || remoteFile.name.replace('.md', ''));
          onProgress(`Downloading new document: ${title}...`);
          
          try {
            const content = await this.downloadFileContent(remoteFile.id);
            const remoteUpdatedAt = Number(remoteFile.appProperties?.updatedAt || Date.now());
            
            const newDoc: Document = {
              id: id,
              title,
              content,
              createdAt: remoteUpdatedAt,
              updatedAt: remoteUpdatedAt,
              revisionId: remoteFile.appProperties?.revisionId || 'rev_initial',
              deviceId: remoteFile.appProperties?.deviceId || 'remote',
              isSynced: 1,
              gdriveId: remoteFile.id,
              gdriveVersion: String(remoteFile.modifiedTime || '1'),
            };

            await db.documents.add(newDoc);
            tombstonesToRemove.push(id); // edited elsewhere after it was deleted here
          } catch (err) {
            console.error(`Failed importing ${remoteFile.name} from Drive`, err);
          }
        }
      }
    }

    // Clean up local tombstones that are no longer present on Google Drive
    const finalTombstones = tombstones.filter((t) => {
      return remoteMap.has(t.id) && !tombstonesToRemove.includes(t.id);
    });
    await db.preferences.put({ key: 'deleted_document_tombstones', value: finalTombstones });

    onProgress('Sync completed successfully!');
  }
}
