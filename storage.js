const DATABASE = 'geohao-browser-records';
const VERSION = 1;
let databasePromise;

function storageError(cause) {
  const name = cause && cause.name;
  if (name === 'QuotaExceededError') {
    return new Error('裝置的網站儲存空間不足，請先匯出紀錄、釋出空間，再試一次。');
  }
  return new Error('無法存取 Geohao 的裝置儲存空間。請確認 Safari 允許儲存網站資料後再試。');
}

function openDatabase() {
  if (databasePromise) return databasePromise;

  databasePromise = new Promise((resolve, reject) => {
    if (!window.indexedDB) {
      reject(storageError());
      return;
    }

    const request = window.indexedDB.open(DATABASE, VERSION);
    let blocked = false;
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore('projects', { keyPath: 'id' });
      database.createObjectStore('preferences', { keyPath: 'key' });
      database.createObjectStore('records', { keyPath: 'id' });
      database.createObjectStore('recordSummaries', { keyPath: 'id' })
        .createIndex('projectId', 'projectId');
    };
    request.onerror = () => reject(storageError(request.error));
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Geohao 的資料正在由另一個分頁使用。請關閉其他 Geohao 分頁後再試。'));
    };
    request.onsuccess = () => {
      const database = request.result;
      if (blocked) {
        database.close();
        return;
      }
      database.onversionchange = () => {
        database.close();
        databasePromise = undefined;
      };
      database.addEventListener('close', () => { databasePromise = undefined; });
      resolve(database);
    };
  }).catch(error => {
    databasePromise = undefined;
    throw error;
  });

  return databasePromise;
}

async function transaction(stores, mode, work) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    let result;
    const tx = database.transaction(stores, mode);
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(storageError(tx.error));

    try {
      work(tx, value => { result = value; });
    } catch (error) {
      tx.abort();
      reject(storageError(error));
    }
  });
}

function read(stores, query) {
  return transaction(stores, 'readonly', (tx, done) => {
    const request = query(tx);
    request.onsuccess = () => done(request.result);
  });
}

function newestFirst(items, dateField) {
  return items.sort((a, b) => {
    const timeA = new Date(a[dateField]).getTime() || 0;
    const timeB = new Date(b[dateField]).getTime() || 0;
    return timeB - timeA;
  });
}

export function projectTemplateFields(project) {
  if (project?.templateFields && typeof project.templateFields === "object" && !Array.isArray(project.templateFields)) {
    return project.templateFields;
  }
  const board = project?.board;
  // The older version stored the layout of the most recently saved board in each project.
  if (board?.templateId && Array.isArray(board.fields) && board.fields.every(field => typeof field.id === "string")) {
    return { [board.templateId]: board.fields.map(({ id, label }) => ({ id, label })) };
  }
  return {};
}

function updateProject(projectId, update) {
  return transaction(['projects'], 'readwrite', (tx, done) => {
    const projects = tx.objectStore('projects');
    const request = projects.get(projectId);
    request.onsuccess = () => {
      if (!request.result) return;
      const project = update(request.result);
      projects.put(project);
      done(project);
    };
  });
}

async function writeNamedProject(projectId, name, update) {
  const result = await transaction(['projects'], 'readwrite', (tx, done) => {
    const projects = tx.objectStore('projects');
    const request = projects.getAll();
    request.onsuccess = () => {
      if (request.result.some(project => project.id !== projectId && project.name === name)) {
        done({ duplicate: true });
        return;
      }
      const project = update(request.result.find(item => item.id === projectId));
      if (project) projects.put(project);
      done({ project });
    };
  });
  if (result.duplicate) throw new Error("已有同名專案，請改用另一個名稱。");
  return result.project;
}

export const store = {
  async listProjects() {
    const projects = await read(['projects'], tx => tx.objectStore('projects').getAll());
    return newestFirst(projects, 'updatedAt');
  },

  saveProject(project) {
    return writeNamedProject(project.id, project.name, () => project);
  },

  renameProject(projectId, name) {
    return writeNamedProject(projectId, name, project => project && { ...project, name });
  },

  async getPreference(key) {
    const entry = await read(['preferences'], tx => tx.objectStore('preferences').get(key));
    return entry ? entry.value : undefined;
  },

  setPreference(key, value) {
    return transaction(['preferences'], 'readwrite', tx => {
      tx.objectStore('preferences').put({ key, value });
    });
  },

  updateDraft(projectId, draft) {
    return updateProject(projectId, project => ({
      ...project,
      templateFields: projectTemplateFields(project),
      board: draft,
    }));
  },

  updateProjectTemplate(projectId, templateId, fields) {
    return updateProject(projectId, project => ({
      ...project,
      templateFields: { ...projectTemplateFields(project), [templateId]: fields },
    }));
  },

  async listRecords(projectId) {
    const records = await read(['recordSummaries'], tx => {
      const summaries = tx.objectStore('recordSummaries');
      return projectId === undefined ? summaries.getAll() : summaries.index('projectId').getAll(projectId);
    });
    return newestFirst(records, 'createdAt');
  },

  getRecord(id) {
    return read(['records'], tx => tx.objectStore('records').get(id));
  },

  saveRecord(record) {
    const { original, stamped, board, ...summary } = record;
    summary.hasOriginal = Boolean(original);
    summary.hasStamped = Boolean(stamped);
    summary.originalType = original && original.type;
    summary.stampedType = stamped && stamped.type;

    return transaction(['records', 'recordSummaries'], 'readwrite', (tx, done) => {
      tx.objectStore('records').put(record);
      tx.objectStore('recordSummaries').put(summary);
      done(record);
    });
  },

  deleteRecord(id) {
    return transaction(['records', 'recordSummaries'], 'readwrite', tx => {
      tx.objectStore('records').delete(id);
      tx.objectStore('recordSummaries').delete(id);
    });
  },
};
