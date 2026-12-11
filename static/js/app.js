// =============================================================================
// DIRECT GOOGLE CLOUD FIRESTORE REST CLIENT (Voor GitHub Pages & Offline/Online)
// =============================================================================
const FIRESTORE_BASE = 'https://firestore.googleapis.com/v1/projects/laas-suite/databases/(default)/documents';

function decodeFirestoreFields(fields) {
  if (!fields) return {};
  const decodeValue = (val) => {
    if (!val) return null;
    if ('stringValue' in val) return val.stringValue;
    if ('integerValue' in val) return parseInt(val.integerValue, 10);
    if ('doubleValue' in val) return parseFloat(val.doubleValue);
    if ('booleanValue' in val) return val.booleanValue;
    if ('nullValue' in val) return null;
    if ('mapValue' in val) {
      const obj = {};
      const f = val.mapValue.fields || {};
      for (const k in f) obj[k] = decodeValue(f[k]);
      return obj;
    }
    if ('arrayValue' in val) {
      return (val.arrayValue.values || []).map(decodeValue);
    }
    return val;
  };
  const obj = {};
  for (const k in fields) {
    obj[k] = decodeValue(fields[k]);
  }
  return obj;
}

function encodeToFirestoreFields(data) {
  const encodeValue = (val) => {
    if (val === null || val === undefined) return { nullValue: null };
    if (typeof val === 'boolean') return { booleanValue: val };
    if (typeof val === 'number') {
      if (Number.isInteger(val)) return { integerValue: val.toString() };
      return { doubleValue: val };
    }
    if (typeof val === 'string') return { stringValue: val };
    if (Array.isArray(val) || typeof val === 'object') {
      return { stringValue: JSON.stringify(val) };
    }
    return { stringValue: String(val) };
  };
  const fields = {};
  for (const k in data) {
    fields[k] = encodeValue(data[k]);
  }
  return fields;
}

const CloudDB = {
  async getDoc(collection, id) {
    try {
      const res = await fetch(`${FIRESTORE_BASE}/${collection}/${encodeURIComponent(id)}`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Firestore HTTP ${res.status}`);
      const doc = await res.json();
      return decodeFirestoreFields(doc.fields);
    } catch (e) {
      console.error(`CloudDB.getDoc(${collection}, ${id}) error:`, e);
      return null;
    }
  },
  async getCollection(collection) {
    try {
      const res = await fetch(`${FIRESTORE_BASE}/${collection}?pageSize=300`);
      if (!res.ok) return [];
      const data = await res.json();
      return (data.documents || []).map(doc => {
        const parsed = decodeFirestoreFields(doc.fields);
        parsed._id = doc.name.split('/').pop();
        return parsed;
      });
    } catch (e) {
      console.error(`CloudDB.getCollection(${collection}) error:`, e);
      return [];
    }
  },
  async updateDoc(collection, id, data) {
    try {
      const fields = encodeToFirestoreFields(data);
      const mask = Object.keys(data).map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
      const url = `${FIRESTORE_BASE}/${collection}/${encodeURIComponent(id)}${mask ? '?' + mask : ''}`;
      const res = await fetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields })
      });
      if (!res.ok) throw new Error(`Firestore HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      console.error(`CloudDB.updateDoc(${collection}, ${id}) error:`, e);
      throw e;
    }
  },
  async setDoc(collection, id, data) {
    try {
      const fields = encodeToFirestoreFields(data);
      const url = `${FIRESTORE_BASE}/${collection}/${encodeURIComponent(id)}`;
      const res = await fetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields })
      });
      if (!res.ok) throw new Error(`Firestore HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      console.error(`CloudDB.setDoc(${collection}, ${id}) error:`, e);
      throw e;
    }
  },
  makeDocId(customer, department, contractName) {
    return `${customer}__${department}__${contractName}`.replace(/[\/\s]/g, '_');
  },
  async saveDossierFull(customer, department, contractName, dossierData, savePoints = false) {
    const docId = this.makeDocId(customer, department, contractName);
    const points = dossierData?.ilac_calculation?.points || [];
    const mainDossier = JSON.parse(JSON.stringify(dossierData || {}));
    delete mainDossier.ilac_points;
    if (mainDossier.ilac_calculation) {
      mainDossier.ilac_calculation.points = [];
    }
    // Keep main doc lean if global pricelist is used and local price_list is huge
    if (mainDossier.price_list?.items?.length > 250) {
      mainDossier.price_list = { ...mainDossier.price_list, items: [] };
    }
    await this.setDoc('dossiers', docId, {
      customer: String(customer),
      department: String(department),
      contract_name: String(contractName),
      status: String(dossierData?.status || 'Concept'),
      duration_years: parseInt(dossierData?.settings?.duration_years) || 3,
      total_points: points.length,
      dossier_json: JSON.stringify(mainDossier),
      updated_at: new Date().toISOString()
    });
    if (savePoints) {
      await this.setDoc('dossier_points', docId, {
        points_count: points.length,
        points_json: JSON.stringify(points)
      });
    }
  },
  async deleteDoc(collection, id) {
    try {
      const url = `${FIRESTORE_BASE}/${collection}/${encodeURIComponent(id)}`;
      const res = await fetch(url, { method: 'DELETE' });
      if (!res.ok && res.status !== 404) throw new Error(`Firestore HTTP ${res.status}`);
      return true;
    } catch (e) {
      console.error(`CloudDB.deleteDoc(${collection}, ${id}) error:`, e);
      throw e;
    }
  },
  async saveDocument(collection, id, data) {
    return this.setDoc(collection, id, { dossier_json: JSON.stringify(data) });
  }
};

// =============================================================================
// CLIENT-SIDE ILAC & PRICELIST ENGINE (Voor Online / GitHub Pages Modus)
// 1-op-1 pariteit met backend/ilac_engine.py & backend/pricelist_engine.py
// =============================================================================
const ClientIlacEngine = {
  round2(v) {
    return Math.round((Number(v) || 0) * 100) / 100;
  },
  round1(v) {
    return Math.round((Number(v) || 0) * 10) / 10;
  },
  parseIlacVolume(volStr, gramPerPompslag = 1.5, mlPerSecond = 1.0) {
    if (volStr === null || volStr === undefined || volStr === '') return [0.0, 'unit', '0'];
    const s = String(volStr).trim();
    const sLow = s.toLowerCase();
    if (sLow.includes('niet van toepassing') || ['0', '0.0', 'none', '-'].includes(sLow)) {
      return [0.0, 'nvt', 'N.v.t.'];
    }
    const m = s.match(/^([0-9]+(?:[.,][0-9]+)?)\s*(.*)$/);
    if (!m) return [0.0, 'unit', s];
    const val = parseFloat(m[1].replace(',', '.')) || 0.0;
    const unitRaw = (m[2] || '').trim().toLowerCase();

    if (['pompslag', 'pompslagen', 'slag', 'slagen'].some(p => unitRaw.includes(p))) {
      const factor = parseFloat(gramPerPompslag) || 1.5;
      const gVal = this.round2(val * factor);
      return [gVal, 'g', `${Math.round(val)} slagen (${gVal.toFixed(1)} g)`];
    }
    if (['seconde', 'seconden', 'sec'].some(p => unitRaw.includes(p))) {
      const factor = parseFloat(mlPerSecond) || 1.0;
      const mlVal = this.round2(val * factor);
      return [mlVal, 'ml', `${Math.round(val)} sec (${mlVal.toFixed(1)} ml)`];
    }
    if (unitRaw.includes('milliliter') || unitRaw === 'ml') {
      return [val, 'ml', `${val.toFixed(1)} ml`];
    }
    if (unitRaw.includes('gram') || unitRaw === 'g' || unitRaw === 'gr') {
      return [val, 'g', `${val.toFixed(1)} g`];
    }
    if (unitRaw.includes('liter') || unitRaw === 'l') {
      return [val, 'L', `${val.toFixed(2)} L`];
    }
    if (unitRaw.includes('kilogram') || unitRaw === 'kg') {
      return [val * 1000.0, 'g', `${val.toFixed(1)} kg`];
    }
    if (unitRaw.includes('stuk') || unitRaw.includes('pcs')) {
      return [val, 'stuks', `${Math.round(val)} stuks`];
    }
    return [val, 'unit', s];
  },

  parseIntervalToDays(intervalVal, unitOfTime = 'D') {
    if (intervalVal === null || intervalVal === undefined || String(intervalVal).trim() === '') return null;
    const val = parseFloat(String(intervalVal).replace(',', '.'));
    if (isNaN(val) || val <= 0) return null;
    const u = String(unitOfTime || 'D').trim().toUpperCase();
    if (u === 'W') return val * 7.0;
    if (u === 'M') return val * (365.0 / 12.0);
    if (u === 'Y') return val * 365.0;
    return val;
  },

  parseIlacWorkbook(arrayBuffer, filename, gramPerPompslag = 1.5, mlPerSecond = 1.0) {
    if (typeof XLSX === 'undefined') {
      throw new Error('SheetJS (XLSX) bibliotheek is niet geladen.');
    }
    const wb = XLSX.read(arrayBuffer, { type: 'array' });
    let wsName = wb.SheetNames[0];
    for (const sn of wb.SheetNames) {
      const rowsCheck = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, defval: null });
      if (rowsCheck.length >= 5) {
        wsName = sn;
        break;
      }
    }
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wsName], { header: 1, defval: null });
    if (!rows || rows.length < 2) {
      throw new Error('Geen geldige ILAC-regels gevonden in het Excel-bestand.');
    }

    const row1 = rows[0] || [];
    const row2 = rows[1] || [];
    const maxCol = Math.max(row1.length, row2.length);
    const headers = {};
    for (let c = 0; c < maxCol; c++) {
      const v1 = row1[c] !== null && row1[c] !== undefined ? String(row1[c]).trim() : '';
      const v2 = row2[c] !== null && row2[c] !== undefined ? String(row2[c]).trim() : '';
      headers[c] = v1 || v2 || `Col_${c + 1}`;
    }

    let colDept = null, colLoc = null, colMachine = null, colPart = null, colMaint = null;
    let colCount = null, colTool = null, colUnitTime = null, colProd = null, colVol = null;
    let colTimeMins = null, colShortRemark = null;
    const taskCols = {};

    for (const [cStr, h] of Object.entries(headers)) {
      const c = parseInt(cStr, 10);
      const hl = h.toLowerCase();
      if (hl.includes('department') || hl.includes('afdeling')) colDept = c;
      else if (hl === 'location' || hl === 'locatie') colLoc = c;
      else if (hl === 'machine') colMachine = c;
      else if ((hl.includes('machine part') || hl.includes('machinedeel')) && !hl.includes('id') && !hl.includes('order') && !hl.includes('uid')) colPart = c;
      else if ((hl.includes('maintenance part') || hl.includes('onderhoudspunt')) && !hl.includes('id') && !hl.includes('uid')) colMaint = c;
      else if (hl === 'number' || hl === 'aantal') colCount = c;
      else if (hl === 'tool') colTool = c;
      else if (hl.includes('unit of time') || hl.includes('tijdseenheid')) colUnitTime = c;
      else if (hl === 'product') colProd = c;
      else if (hl === 'volume') colVol = c;
      else if (hl.includes('short remark') || hl.includes('korte opmerking')) colShortRemark = c;
      else if (hl.includes('time in minutes') || hl.includes('tijd in minuten')) colTimeMins = c;
      else if (['visuele', 'smeren', 'vervangen', 'oliewissel', 'staalname', 'bijvullen', 'reinigen'].some(t => hl.includes(t))) {
        taskCols[c] = h;
      }
    }

    for (let c = 17; c < Math.min(24, maxCol); c++) {
      if (!(c in taskCols) && c !== colUnitTime && c !== colProd) {
        const h = headers[c] || `Taak_${c + 1}`;
        const hl = h.toLowerCase();
        if (h && !hl.includes('unit') && !hl.includes('tijdseenheid') && !hl.includes('color') && !hl.includes('print') && !hl.includes('product')) {
          taskCols[c] = h;
        }
      }
    }

    const r2First = row2[0] ? String(row2[0]).trim() : '';
    const startIdx = ['Afdeling', 'Department', 'Locatie'].includes(r2First) ? 2 : 1;
    const points = [];
    let pointIdCounter = 1;

    for (let r = startIdx; r < rows.length; r++) {
      const row = rows[r] || [];
      const deptVal = colDept !== null && row[colDept] !== null && row[colDept] !== undefined ? String(row[colDept]).trim() : '';
      const locVal = colLoc !== null && row[colLoc] !== null && row[colLoc] !== undefined ? String(row[colLoc]).trim() : '';
      const prodVal = colProd !== null && row[colProd] !== null && row[colProd] !== undefined ? String(row[colProd]).trim() : '';
      if (!deptVal && !locVal && !prodVal) continue;

      const machineVal = colMachine !== null && row[colMachine] != null ? String(row[colMachine]).trim() : '';
      const partVal = colPart !== null && row[colPart] != null ? String(row[colPart]).trim() : '';
      const maintVal = colMaint !== null && row[colMaint] != null ? String(row[colMaint]).trim() : '';

      let countVal = 1;
      if (colCount !== null && row[colCount] != null && row[colCount] !== '') {
        const parsedC = parseInt(row[colCount], 10);
        if (!isNaN(parsedC) && parsedC > 0) countVal = parsedC;
      }

      const toolVal = colTool !== null && row[colTool] != null ? String(row[colTool]).trim() : '';
      const timeUnitVal = colUnitTime !== null && row[colUnitTime] != null && String(row[colUnitTime]).trim() !== '' ? String(row[colUnitTime]).trim() : 'D';
      const volRaw = colVol !== null && row[colVol] != null ? String(row[colVol]).trim() : '';
      const remarkRaw = colShortRemark !== null && row[colShortRemark] != null ? String(row[colShortRemark]).trim() : '';

      let timeMins = 0.0;
      if (colTimeMins !== null && row[colTimeMins] != null && row[colTimeMins] !== '') {
        const parsedM = parseFloat(String(row[colTimeMins]).replace(',', '.'));
        if (!isNaN(parsedM)) timeMins = parsedM;
      }

      const [volNum, volStdUnit, volDisplay] = this.parseIlacVolume(volRaw, gramPerPompslag, mlPerSecond);
      const prodName = prodVal || 'Niet van toepassing';

      const tasks = [];
      for (const [tcStr, tname] of Object.entries(taskCols)) {
        const tc = parseInt(tcStr, 10);
        const tVal = row[tc];
        if (tVal !== null && tVal !== undefined && String(tVal).trim() !== '') {
          const intervalDays = this.parseIntervalToDays(tVal, timeUnitVal);
          if (intervalDays && intervalDays > 0) {
            tasks.push({
              task_name: tname,
              interval_raw: tVal,
              unit_of_time: timeUnitVal,
              interval_days: this.round1(intervalDays),
              annual_frequency: Math.round((365.0 / intervalDays) * 1000) / 1000
            });
          }
        }
      }

      points.push({
        point_id: `P_${String(pointIdCounter).padStart(4, '0')}`,
        row_num: r + 1,
        department: deptVal,
        location: locVal,
        machine: machineVal,
        machine_part: partVal,
        maintenance_part: maintVal,
        point_count: countVal,
        tool: toolVal,
        product_name: prodName,
        volume_raw: volRaw,
        volume_numeric: volNum,
        volume_unit: volStdUnit,
        volume_display: volDisplay,
        short_remark: remarkRaw,
        time_in_minutes: timeMins,
        tasks: tasks
      });
      pointIdCounter++;
    }

    return {
      filename: filename,
      total_points: points.length,
      task_categories: Object.values(taskCols),
      points: points
    };
  },

  parseVolumeString(contentStr) {
    if (!contentStr) return [1.0, 'unit'];
    const s = String(contentStr).trim().toLowerCase();
    const mMl = s.match(/([0-9]+(?:\.[0-9]+)?)\s*ml/);
    if (mMl) return [parseFloat(mMl[1]) / 1000.0, 'L'];
    const mL = s.match(/([0-9]+(?:\.[0-9]+)?)\s*(?:liter|l\b)/);
    if (mL) return [parseFloat(mL[1]), 'L'];
    const mG = s.match(/([0-9]+(?:\.[0-9]+)?)\s*g(?:ram)?/);
    if (mG) return [parseFloat(mG[1]) / 1000.0, 'kg'];
    const mKg = s.match(/([0-9]+(?:\.[0-9]+)?)\s*kg/);
    if (mKg) return [parseFloat(mKg[1]), 'kg'];
    const mSt = s.match(/([0-9]+(?:\.[0-9]+)?)\s*(?:stuks?|pcs?|st\b)/);
    if (mSt) return [parseFloat(mSt[1]), 'stuks'];
    return [1.0, 'unit'];
  },

  parsePriceListWorkbook(arrayBuffer, filename) {
    if (typeof XLSX === 'undefined') throw new Error('SheetJS (XLSX) niet beschikbaar.');
    const wb = XLSX.read(arrayBuffer, { type: 'array' });
    const items = [];
    for (const sheetname of wb.SheetNames) {
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetname], { header: 1, defval: null });
      let currentProduct = sheetname.trim();
      let currentItem = null;
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r] || [];
        const [c1, c2, c3, c4, c5, c6, c7, c8] = row;
        if (c1 && typeof c1 === 'string' && !c2 && !c3 && !c4) {
          const txt = c1.trim();
          if (txt && !txt.startsWith('*') && txt.length > 2 && !txt.toLowerCase().includes('prijs')) {
            currentProduct = txt;
            currentItem = null;
            continue;
          }
        }
        if (c1 && ['artikelnr', 'artikelnr.', 'art.nr'].includes(String(c1).trim().toLowerCase())) {
          currentItem = null;
          continue;
        }
        let artNr = null;
        if (c1 !== null && c1 !== undefined) {
          if (typeof c1 === 'number' && c1 > 0) artNr = String(Math.trunc(c1));
          else if (typeof c1 === 'string' && /^\d+$/.test(c1.trim())) artNr = c1.trim();
        }
        if (artNr) {
          let price = null;
          for (const pc of [c7, c6, c8, c5]) {
            if (typeof pc === 'number' && pc > 0) { price = this.round2(pc); break; }
          }
          let qty = (typeof c4 === 'number' && c4 > 0) ? Math.trunc(c4) : 1;
          let extraDesc = '';
          for (const dc of [c4, c3]) {
            if (typeof dc === 'string' && dc.trim().length > 1 && dc.trim() !== '*') { extraDesc = dc.trim(); break; }
          }
          const content = (c2 && c2 !== '*') ? String(c2).trim() : '';
          const packaging = (c3 && c3 !== '*' && c3 !== extraDesc) ? String(c3).trim() : '';
          const [volNum, volUnit] = this.parseVolumeString(content || extraDesc);
          let fullName = currentProduct;
          if (extraDesc && extraDesc.toLowerCase() !== currentProduct.toLowerCase()) {
            fullName = `${currentProduct} - ${extraDesc}`.trim();
            if (content && !fullName.includes(content)) fullName += ` (${content})`;
          } else if (content || packaging) {
            fullName = `${currentProduct} (${content} ${packaging})`.trim();
          }
          if (price) {
            currentItem = {
              article_nr: artNr,
              product_name: currentProduct,
              description: fullName,
              category: sheetname.trim(),
              content: content,
              packaging: packaging || (fullName.toLowerCase().includes('spuitbus') ? 'spuitbus' : 'stuks'),
              unit_price: price,
              volume_val: volNum,
              volume_unit: volUnit,
              tiers: [{ min_qty: qty, unit_price: price }],
              discount_pct: 0.0,
              net_price: price,
              is_custom: false
            };
            items.push(currentItem);
          } else {
            currentItem = null;
          }
        } else if (currentItem !== null) {
          let tierQty = (typeof c4 === 'number' && c4 > 1) ? Math.trunc(c4) : ((typeof c3 === 'number' && c3 > 1) ? Math.trunc(c3) : null);
          let tierPrice = null;
          for (const pc of [c6, c5, c7, c8]) {
            if (typeof pc === 'number' && pc > 0) { tierPrice = this.round2(pc); break; }
          }
          if (tierQty && tierPrice && !currentItem.tiers.some(t => t.min_qty === tierQty)) {
            currentItem.tiers.push({ min_qty: tierQty, unit_price: tierPrice });
            currentItem.tiers.sort((a, b) => (a.min_qty || 1) - (b.min_qty || 1));
          }
        }
      }
    }
    return { filename, total_items: items.length, items };
  },

  normalizeProductName(p) {
    const pClean = String(p || '').toLowerCase().replace(/interflon/g, '').trim();
    const isAero = ['(aerosol)', 'aerosol', 'spuitbus'].some(w => pClean.includes(w));
    let pBase = pClean.replace(/[(\[{].*?[)\]}]/g, '');
    pBase = pBase.replace(/\s*-\s*(ls|lube-shuttle|shuttle|service pack|vulpomp)/gi, '');
    pBase = pBase.split(/\s+/).join(' ').trim();
    return [pBase, isAero];
  },

  getTierPrice(tiers, quantity) {
    if (!Array.isArray(tiers) || tiers.length === 0) return [null, 1];
    const sorted = [...tiers].sort((a, b) => (a.min_qty || 1) - (b.min_qty || 1));
    const qty = parseFloat(quantity) || 1.0;
    let bestPrice = sorted[0].unit_price || 0.0;
    let bestMin = sorted[0].min_qty || 1;
    for (const t of sorted) {
      if (qty >= (parseFloat(t.min_qty) || 1)) {
        bestPrice = t.unit_price ?? bestPrice;
        bestMin = t.min_qty || 1;
      }
    }
    return [this.round2(bestPrice), bestMin];
  },

  matchToolToPricelist(toolName, pricelistItems) {
    if (!toolName || !Array.isArray(pricelistItems) || !pricelistItems.length) return [];
    const tl = toolName.toLowerCase().trim();
    const preferredCats = ['Hulpmaterialen', 'Automatic lubrication', 'Interflon hardware', 'Diversen'];
    let keywords = [tl];
    if (tl.includes('accugreaser') || tl.includes('vetpistool')) keywords = ['lube-shuttle grease gun', 'lube-shuttle tg', 'one hand grease gun', 'grease gun'];
    else if (tl.includes('cls filler') || tl.includes('vulpomp')) keywords = ['zuig- en vulpomp', 'vulpomp', 'filling set', 'vatpomp'];
    else if (tl.includes('staalname')) keywords = ['staalnamepompje', 'staalname', 'tube'];
    else if (tl.includes('single point lubricator') || tl.includes('spl')) keywords = ['single point lubricator', 'filling set', 'bracket', 'terugslagventiel'];
    else if (tl.includes('service pack')) keywords = ['servicepack', 'service pack', 'single point lubricator'];
    else if (tl.includes('oliekan')) keywords = ['kraan', 'schenkkan', 'jerrycan', 'zuig- en vulpomp'];
    else if (tl.includes('spuitbus') || tl.includes('spray')) keywords = ['handgreep', 'spuitlans', 'nevelsysteem'];

    const seen = new Set();
    const matches = [];
    for (const it of pricelistItems) {
      const art = it.article_nr;
      if (seen.has(art)) continue;
      const desc = String(it.description || '').toLowerCase();
      let score = 0;
      for (const kw of keywords) { if (desc.includes(kw)) score += 40; }
      if (preferredCats.includes(it.category || '')) score += 10;
      if (score > 0) { seen.add(art); matches.push([score, it]); }
    }
    matches.sort((a, b) => b[0] - a[0]);
    return matches.slice(0, 4).map(m => m[1]);
  },

  findCandidatePackagings(prodName, pricelistItems, toolName = '') {
    if (!Array.isArray(pricelistItems) || !pricelistItems.length || !prodName) return [];
    const pClean = String(prodName).toLowerCase().replace(/interflon/g, '').trim();
    const [baseName, isAerosol] = this.normalizeProductName(prodName);
    const toolLower = String(toolName || '').toLowerCase();

    const isServicePack = toolLower.includes('service pack') || toolLower.includes('servicepack') || pClean.includes('service pack') || pClean.includes('servicepack');
    const isIspl = (toolLower.includes('single point lubricator') || toolLower.includes('ispl') || toolLower.includes('spl') || pClean.includes('single point lubricator') || pClean.includes('ispl')) && !isServicePack;
    const wantsAerosol = isAerosol || ['spuitbus', 'aerosol', 'spray'].some(w => toolLower.includes(w));
    const wantsLubeShuttle = ['ls', 'lube-shuttle', 'shuttle'].some(w => pClean.includes(w)) || toolLower.includes('accugreaser');
    const wantsBulk = ['vulpomp', 'cls filler', 'oliekan', 'vatpomp', 'bulk'].some(w => toolLower.includes(w));

    const allPackagings = [];
    const seenArticles = new Set();

    if (isServicePack) {
      const lubCode = baseName.replace(/service\s*pack/gi, '').trim();
      const lubToks = lubCode.split(/[\s\-_/]+/).filter(w => w && !['grease', 'oil', 'lube', 'vet', 'olie', 'stuks'].includes(w));
      for (const it of pricelistItems) {
        const desc = String(it.description || '').toLowerCase();
        const cat = String(it.category || '').toLowerCase();
        const art = String(it.article_nr || '').trim();
        if ((desc.includes('servicepack') || desc.includes('service pack') || cat.includes('servicepack')) && lubToks.length && lubToks.every(t => desc.includes(t))) {
          if (art && !seenArticles.has(art)) { seenArticles.add(art); allPackagings.push(it); }
        }
      }
    } else if (isIspl) {
      const lubCode = baseName.replace(/single\s*point\s*lubricator|ispl|125ml|60ml|250ml/gi, '').trim();
      const lubToks = lubCode.split(/[\s\-_/]+/).filter(w => w && !['grease', 'oil', 'lube', 'vet', 'olie', 'stuks'].includes(w));
      for (const it of pricelistItems) {
        const desc = String(it.description || '').toLowerCase();
        const pn = String(it.product_name || '').toLowerCase();
        const art = String(it.article_nr || '').trim();
        if ((desc.includes('single point lubricator') || pn.includes('single point lubricator')) && !desc.includes('servicepack')) {
          if (['leeg', 'batterij', 'terugslagventiel', 'filling set', 'bracket', 'connect'].some(acc => desc.includes(acc))) continue;
          if (lubToks.length && lubToks.every(t => desc.includes(t))) {
            if (art && !seenArticles.has(art)) { seenArticles.add(art); allPackagings.push(it); }
          }
        }
      }
    } else {
      for (const it of pricelistItems) {
        const [itBase] = this.normalizeProductName(it.product_name || '');
        const art = String(it.article_nr || '').trim();
        if (itBase && itBase === baseName) {
          if (art && !seenArticles.has(art)) { seenArticles.add(art); allPackagings.push(it); }
        } else if (!itBase) {
          const desc = String(it.description || '').toLowerCase();
          if (desc.startsWith(baseName + ' -') || desc.startsWith(baseName + ' (')) {
            if (art && !seenArticles.has(art)) { seenArticles.add(art); allPackagings.push(it); }
          }
        }
      }
    }

    const scorePackaging = (m) => {
      const pkg = String(m.packaging || '').toLowerCase();
      const cnt = String(m.content || '').toLowerCase();
      const desc = String(m.description || '').toLowerCase();
      const [, itAero] = this.normalizeProductName(m.product_name || '');
      const isItAero = itAero || pkg.includes('spuitbus') || pkg.includes('aerosol') || desc.includes('spuitbus');
      let score = 0;
      if (isServicePack) {
        if (toolLower.includes('250 ml') && desc.includes('250 ml')) score += 120;
        else if (toolLower.includes('60 ml') && desc.includes('60 ml')) score += 120;
        else if (toolLower.includes('125 ml') && desc.includes('125 ml')) score += 120;
        else if (toolLower.includes('500 ml') && desc.includes('500 ml')) score += 120;
        else score += 50;
      } else if (isIspl) {
        if ((toolLower.includes('125') || pClean.includes('125')) && desc.includes('125 ml')) score += 120;
        else if ((toolLower.includes('60') || pClean.includes('60')) && desc.includes('60 ml')) score += 120;
        else if ((toolLower.includes('250') || pClean.includes('250')) && desc.includes('250 ml')) score += 120;
        score += 50;
      } else if (wantsLubeShuttle) {
        if (pkg.includes('lube-shuttle') || pkg.includes('shuttle') || desc.includes('lube-shuttle')) score += 100;
        else if (pkg.includes('patroon') || pkg.includes('patr') || pkg.includes('cartridge')) score += 60;
      } else if (wantsBulk) {
        if (['vat', 'emmer', 'jerrycan', 'can', 'drum', 'pail'].some(w => pkg.includes(w))) score += 100;
        if (['13 liter', '16 kg', '20 l', '20 liter', '50 kg', '60 l', '120 kg', '180 kg', '200 l'].some(w => cnt.includes(w))) score += 60;
      } else if (wantsAerosol) {
        if (isItAero) score += 100;
      } else {
        if (!isItAero) score += 20;
      }
      return score;
    };

    allPackagings.sort((a, b) => scorePackaging(b) - scorePackaging(a));
    return allPackagings;
  },

  calculateIlacRequirements(points, opts = {}) {
    const years = Math.max(1, parseInt(opts.contract_years) || 3);
    const contractDays = years * 365.0;
    const pricelistItems = opts.pricelist_items || [];
    const manualItems = opts.manual_items || [];
    const gramPerPompslag = parseFloat(opts.gram_per_pompslag) || 1.5;
    const mlPerSecond = parseFloat(opts.ml_per_second) || 1.0;
    const packagingOverrides = opts.packaging_overrides || {};
    const unitsOverrides = opts.units_overrides || {};
    const tierOverrides = opts.tier_overrides || {};
    const globalDiscountPct = opts.global_discount_pct;
    const categoryDiscounts = opts.category_discounts || {};
    const manualProductOverrides = opts.manual_product_overrides || {};

    const productTotals = {};
    const evaluatedLongTasks = [];
    let recurringExecutionMinutesPerYear = 0.0;
    let oneOffExecutionMinutes = 0.0;
    let recurringOilAnalysesPerYear = 0.0;
    let oneOffOilAnalyses = 0.0;
    const detectedToolsMap = {};

    for (const pt of (points || [])) {
      const count = parseInt(pt.point_count) || 1;
      const mins = parseFloat(pt.time_in_minutes) || 0.0;
      const remark = String(pt.short_remark || '').toLowerCase();
      const prod = pt.product_name || '';
      const tool = String(pt.tool || 'Standaard').trim() || 'Standaard';

      if (tool && !['niet van toepassing', 'none', '-', 'visueel'].includes(tool.toLowerCase())) {
        if (!detectedToolsMap[tool]) {
          detectedToolsMap[tool] = { tool_name: tool, point_count: 0, sample_points: [] };
        }
        detectedToolsMap[tool].point_count += count;
        if (detectedToolsMap[tool].sample_points.length < 3) {
          detectedToolsMap[tool].sample_points.push(`${pt.machine || ''} - ${pt.maintenance_part || ''}`);
        }
      }

      for (const t of (pt.tasks || [])) {
        const tname = String(t.task_name || '');
        const intervalD = parseFloat(t.interval_days) || 0;
        const freq = parseFloat(t.annual_frequency) || 0;
        const isOneOffTask = years > 1 ? (intervalD >= contractDays - 0.5) : (intervalD > 365.5);

        if (isOneOffTask) {
          oneOffExecutionMinutes += mins;
          if (['analyse', 'staalname', 'staal', 'bemonstering'].some(w => tname.toLowerCase().includes(w))) {
            oneOffOilAnalyses += count;
          }
        } else {
          recurringExecutionMinutesPerYear += (mins * freq);
          if (['analyse', 'staalname', 'staal', 'bemonstering'].some(w => tname.toLowerCase().includes(w))) {
            recurringOilAnalysesPerYear += (count * freq);
          }
        }
      }

      if (!prod || ['niet van toepassing', 'none', '-'].includes(prod.toLowerCase())) continue;

      let volStd = parseFloat(pt.volume_numeric) || 0.0;
      let stdUnit = pt.volume_unit || 'unit';
      if (pt.volume_raw) {
        const parsedV = this.parseIlacVolume(pt.volume_raw, gramPerPompslag, mlPerSecond);
        volStd = parsedV[0];
        stdUnit = parsedV[1];
      }

      const comboKey = `${prod}___${tool}`;
      if (!productTotals[comboKey]) {
        productTotals[comboKey] = {
          product_name: prod,
          tool: tool,
          combo_key: comboKey,
          points_count: 0,
          single_pass_minutes: 0.0,
          annual_volume: 0.0,
          volume_unit: stdUnit,
          tasks_summary: {},
          total_contract_volume: 0.0,
          long_interval_points: 0
        };
      }
      productTotals[comboKey].points_count += count;
      productTotals[comboKey].single_pass_minutes += mins;

      for (const t of (pt.tasks || [])) {
        const tname = String(t.task_name || '');
        const intervalD = parseFloat(t.interval_days) || 0;
        const freq = parseFloat(t.annual_frequency) || 0;
        const isOneOffTask = years > 1 ? (intervalD >= contractDays - 0.5) : (intervalD > 365.5);
        const isReservoirCheck = (tname.toLowerCase().includes('bijvullen') || remark.includes('top-up') || remark.includes('indien nodig')) && intervalD <= 14 && volStd >= 1.0 && stdUnit === 'L';

        let annVol = 0.0;
        if (isReservoirCheck) {
          annVol = count * Math.max(0.5, volStd * 0.15);
        } else if (isOneOffTask) {
          productTotals[comboKey].long_interval_points += count;
          evaluatedLongTasks.push({
            point_id: pt.point_id,
            machine: pt.machine,
            maintenance_part: pt.maintenance_part,
            product_name: prod,
            tool: tool,
            task_name: tname,
            interval_days: intervalD,
            interval_years: this.round1(intervalD / 365.0),
            contract_years: years,
            volume_numeric: volStd * count,
            volume_unit: stdUnit,
            status: intervalD > contractDays ? 'Buiten standaard contractduur' : 'Eenmalig binnen contractduur'
          });
          annVol = (count * volStd) / years;
        } else {
          const isDiscrete = tname.toLowerCase().includes('vervangen') || tool.toLowerCase().includes('service pack') || tool.toLowerCase().includes('single point lubricator') || tool.toLowerCase().includes('ispl') || prod.toLowerCase().includes('service pack') || stdUnit === 'stuks';
          const calcFreq = (isDiscrete && intervalD >= 14) ? Math.round(365.0 / intervalD) : freq;
          annVol = count * volStd * calcFreq;
        }
        productTotals[comboKey].annual_volume += annVol;
        productTotals[comboKey].tasks_summary[tname] = (productTotals[comboKey].tasks_summary[tname] || 0) + count;
      }
    }

    const sortedEntries = Object.entries(productTotals).sort((a, b) => {
      const cmp = a[1].product_name.localeCompare(b[1].product_name);
      return cmp !== 0 ? cmp : a[1].tool.localeCompare(b[1].tool);
    });

    const aggregatedList = [];
    let totalProductsCost = 0.0;

    for (const [comboKey, pdata] of sortedEntries) {
      const prodName = pdata.product_name;
      const toolName = pdata.tool;
      const totVol = this.round2(pdata.annual_volume * years);
      pdata.total_contract_volume = totVol;
      pdata.annual_volume = this.round2(pdata.annual_volume);
      const prodUnit = pdata.volume_unit;

      const candidates = this.findCandidatePackagings(prodName, pricelistItems, toolName);
      let matchedItem = candidates.length ? candidates[0] : null;

      if (packagingOverrides && typeof packagingOverrides === 'object') {
        const overrideArt = String(packagingOverrides[comboKey] || packagingOverrides[prodName] || '');
        if (overrideArt) {
          const matchedOverride = pricelistItems.find(c => String(c.article_nr) === overrideArt);
          if (matchedOverride) {
            matchedItem = matchedOverride;
            if (!candidates.some(c => String(c.article_nr) === overrideArt)) {
              candidates.unshift(matchedOverride);
            }
          }
        }
      }

      const isAerosolProd = prodName.toLowerCase().includes('aerosol') || prodName.toLowerCase().includes('spuitbus') || ['spuitbus', 'aerosol', 'spray'].some(w => toolName.toLowerCase().includes(w));
      const normVol = (prodUnit === 'ml' || prodUnit === 'g') ? (totVol / 1000.0) : totVol;
      const isSpLine = toolName.toLowerCase().includes('service pack') || toolName.toLowerCase().includes('servicepack') || prodName.toLowerCase().includes('service pack') || prodName.toLowerCase().includes('servicepack');
      const isIsplLine = (toolName.toLowerCase().includes('single point lubricator') || prodName.toLowerCase().includes('ispl') || toolName.toLowerCase().includes('spl')) && !isSpLine;
      const wantsLubeShuttle = ['ls', 'lube-shuttle', 'shuttle'].some(w => prodName.toLowerCase().includes(w)) || toolName.toLowerCase().includes('accugreaser');
      const isRestrictedPack = isSpLine || isIsplLine || wantsLubeShuttle;

      if (candidates.length && !isAerosolProd && !isRestrictedPack) {
        for (const cand of candidates) {
          const candVol = parseFloat(cand.volume_val) || 1.0;
          if (normVol > 50 && candVol >= 10) { matchedItem = cand; break; }
          else if (normVol > 10 && candVol >= 4) { matchedItem = cand; break; }
        }
      } else if (candidates.length && isAerosolProd) {
        const spuitbussen = candidates.filter(c => String(c.packaging || '').toLowerCase().includes('spuitbus') || String(c.description || '').toLowerCase().includes('spuitbus'));
        if (spuitbussen.length) matchedItem = spuitbussen[0];
      }

      let packagingDesc = 'Standaard verpakking';
      let unitNetPrice = 0.0, artNr = '-', discountPct = 0.0, basePrice = 0.0;
      let packVal = 1.0, packU = prodUnit, tiers = [], activeTierMin = 1, itemCategory = 'Smeermiddelen';

      if (matchedItem) {
        artNr = matchedItem.article_nr || '-';
        packagingDesc = `${matchedItem.content || ''} ${matchedItem.packaging || ''}`.trim();
        itemCategory = matchedItem.category || 'Smeermiddelen';
        discountPct = parseFloat(matchedItem.discount_pct) || 0.0;
        packVal = parseFloat(matchedItem.volume_val) || 1.0;
        packU = matchedItem.volume_unit || prodUnit;
        tiers = matchedItem.tiers || [];
      }

      const catKey = String(itemCategory || '').trim().toLowerCase();
      let matchedCatDiscount = null;
      if (categoryDiscounts && typeof categoryDiscounts === 'object') {
        for (const [cName, cVal] of Object.entries(categoryDiscounts)) {
          if (cVal !== null && cVal !== undefined && String(cVal).trim() !== '') {
            const cClean = cName.trim().toLowerCase();
            if (cClean === catKey) { matchedCatDiscount = parseFloat(cVal); break; }
            if (cClean.includes('olie') && catKey.includes('olie') && cClean.includes('food') === catKey.includes('food')) { matchedCatDiscount = parseFloat(cVal); break; }
            if (cClean.includes('vet') && catKey.includes('vet') && cClean.includes('food') === catKey.includes('food')) { matchedCatDiscount = parseFloat(cVal); break; }
          }
        }
      }
      if (matchedCatDiscount !== null && !isNaN(matchedCatDiscount)) discountPct = matchedCatDiscount;
      else if (globalDiscountPct !== null && globalDiscountPct !== undefined && parseFloat(globalDiscountPct) > 0) discountPct = parseFloat(globalDiscountPct);

      let packsNeeded = 0;
      if (totVol > 0) {
        if (isSpLine || isIsplLine || prodUnit === 'stuks') {
          if (prodUnit === 'stuks') packsNeeded = Math.round(totVol);
          else if (packagingDesc.includes('250') || toolName.includes('250')) packsNeeded = Math.round(totVol / 250.0);
          else if (packagingDesc.includes('125') || toolName.includes('125')) packsNeeded = Math.round(totVol / 125.0);
          else if (packagingDesc.includes('60') || toolName.includes('60')) packsNeeded = Math.round(totVol / 60.0);
          else if (packagingDesc.includes('500') || toolName.includes('500')) packsNeeded = Math.round(totVol / 500.0);
          else packsNeeded = Math.round(totVol / (packU === 'L' ? packVal * 1000.0 : (packVal > 0 ? packVal : 1.0)));
          packsNeeded = Math.max(1, packsNeeded);
        } else if (prodUnit === packU) {
          packsNeeded = packVal > 0 ? Math.ceil(totVol / packVal) : Math.ceil(totVol);
        } else if ((prodUnit === 'ml' && packU === 'L') || (prodUnit === 'g' && (packU === 'kg' || packU === 'L'))) {
          packsNeeded = packVal > 0 ? Math.ceil((totVol / 1000.0) / packVal) : Math.ceil(totVol / 1000.0);
        } else if (prodUnit === 'L' && packU === 'ml') {
          packsNeeded = packVal > 0 ? Math.ceil((totVol * 1000.0) / packVal) : Math.ceil(totVol);
        } else {
          packsNeeded = packVal > 0 ? Math.ceil(totVol / packVal) : Math.ceil(totVol);
        }
      }

      let isManualUnits = false;
      if (unitsOverrides && typeof unitsOverrides === 'object') {
        const ovU = unitsOverrides[comboKey] ?? unitsOverrides[prodName];
        if (ovU !== null && ovU !== undefined && parseInt(ovU) > 0) {
          packsNeeded = parseInt(ovU);
          isManualUnits = true;
        }
      }

      let isManualTier = false;
      if (tierOverrides && typeof tierOverrides === 'object' && tiers.length) {
        const ovT = tierOverrides[comboKey] ?? tierOverrides[prodName];
        if (ovT !== null && ovT !== undefined) {
          const targetMin = parseInt(ovT);
          const matchingT = tiers.find(t => parseInt(t.min_qty || 1) === targetMin);
          if (matchingT) {
            basePrice = parseFloat(matchingT.unit_price) || 0.0;
            activeTierMin = targetMin;
            unitNetPrice = this.round2(basePrice * (1.0 - discountPct / 100.0));
            isManualTier = true;
          }
        }
      }

      if (!isManualTier) {
        if (tiers.length) {
          const [tp, tMin] = this.getTierPrice(tiers, packsNeeded);
          basePrice = tp;
          activeTierMin = tMin;
          unitNetPrice = this.round2(tp * (1.0 - discountPct / 100.0));
        } else if (matchedItem) {
          basePrice = parseFloat(matchedItem.unit_price) || 0.0;
          unitNetPrice = this.round2(basePrice * (1.0 - discountPct / 100.0));
          tiers = [{ min_qty: 1, unit_price: basePrice }];
        }
      }

      let isMissingArticle = false, missingReason = '', isManualProduct = false;
      if (manualProductOverrides && typeof manualProductOverrides === 'object') {
        const mData = manualProductOverrides[comboKey] || manualProductOverrides[prodName];
        if (mData && typeof mData === 'object') {
          if (mData.article_nr) artNr = String(mData.article_nr);
          if (mData.packaging) packagingDesc = String(mData.packaging);
          if (mData.unit_price !== undefined && parseFloat(mData.unit_price) > 0) {
            basePrice = parseFloat(mData.unit_price);
            discountPct = parseFloat(mData.discount_pct ?? discountPct) || 0;
            unitNetPrice = this.round2(basePrice * (1.0 - discountPct / 100.0));
          }
          if (mData.category) itemCategory = String(mData.category);
          isManualProduct = true;
        }
      }

      if (!isManualProduct && (!matchedItem || ['-', '', null, undefined].includes(artNr) || basePrice === 0.0)) {
        isMissingArticle = true;
        if (isIsplLine) {
          const cleanP = prodName.replace(/Interflon Single Point Lubricator/gi, '').replace(/Interflon/gi, '').trim();
          missingReason = `ISPL met ${cleanP} bestaat nog niet in catalogus - manueel invullen`;
        } else if (isSpLine) {
          missingReason = 'Servicepack bestaat nog niet in catalogus - manueel invullen';
        } else {
          missingReason = 'Product / verpakking bestaat nog niet in catalogus - manueel invullen';
        }
      }

      const lineTotal = this.round2(packsNeeded * unitNetPrice);
      totalProductsCost += lineTotal;

      let annDisp = '', totDisp = '';
      if (prodUnit === 'ml') {
        annDisp = pdata.annual_volume < 1000 ? `${Math.round(pdata.annual_volume)} ml` : `${(pdata.annual_volume / 1000.0).toFixed(2)} L`;
        totDisp = totVol < 1000 ? `${Math.round(totVol)} ml` : `${(totVol / 1000.0).toFixed(2)} L`;
      } else if (prodUnit === 'g') {
        annDisp = pdata.annual_volume < 1000 ? `${Math.round(pdata.annual_volume)} g` : `${(pdata.annual_volume / 1000.0).toFixed(2)} kg`;
        totDisp = totVol < 1000 ? `${Math.round(totVol)} g` : `${(totVol / 1000.0).toFixed(2)} kg`;
      } else if (prodUnit === 'L') {
        annDisp = `${pdata.annual_volume.toFixed(2)} L`;
        totDisp = `${totVol.toFixed(2)} L`;
      } else {
        annDisp = `${pdata.annual_volume.toFixed(1)} ${prodUnit}`;
        totDisp = `${totVol.toFixed(1)} ${prodUnit}`;
      }

      const packOptions = candidates.map(c => ({
        article_nr: c.article_nr,
        description: c.description,
        packaging: `${c.content || ''} ${c.packaging || ''}`.trim(),
        unit_price: c.unit_price || 0.0,
        net_price: c.net_price || 0.0,
        volume_val: c.volume_val || 1.0,
        volume_unit: c.volume_unit || prodUnit,
        tiers: c.tiers || []
      }));

      aggregatedList.push({
        combo_key: comboKey,
        product_name: prodName,
        tool: toolName,
        points_count: pdata.points_count,
        single_pass_minutes: this.round1(pdata.single_pass_minutes),
        single_pass_hours: this.round2(pdata.single_pass_minutes / 60.0),
        annual_volume_display: annDisp,
        contract_volume_display: totDisp,
        annual_volume_numeric: pdata.annual_volume,
        contract_volume_numeric: totVol,
        volume_unit: prodUnit,
        packaging: packagingDesc,
        article_nr: artNr,
        category: itemCategory,
        packages_needed: packsNeeded,
        base_unit_price: basePrice,
        discount_pct: discountPct,
        net_unit_price: unitNetPrice,
        line_total: lineTotal,
        candidate_packagings: packOptions,
        tiers: tiers,
        active_tier_min: activeTierMin,
        is_manual_units: isManualUnits,
        is_manual_tier: isManualTier,
        is_manual_product: isManualProduct,
        is_missing_article: isMissingArticle,
        missing_reason: missingReason,
        tasks_breakdown: pdata.tasks_summary,
        long_interval_points: pdata.long_interval_points
      });
    }

    const toolChecklist = Object.entries(detectedToolsMap)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([toolName, tInfo]) => {
        const suggestions = this.matchToolToPricelist(toolName, pricelistItems);
        return {
          tool_name: toolName,
          point_count: tInfo.point_count,
          sample_points: tInfo.sample_points,
          status: 'pending',
          suggested_items: suggestions.map(s => ({
            article_nr: s.article_nr,
            description: s.description,
            category: s.category,
            unit_price: s.unit_price || 0.0,
            packaging: s.packaging || 'stuks',
            tiers: s.tiers || []
          })),
          selected_article_nr: suggestions[0]?.article_nr || null,
          recommended_qty: Math.max(1, Math.ceil(tInfo.point_count / 50))
        };
      });

    let totalManualCost = 0.0;
    const processedManual = (manualItems || []).map(m => {
      const qty = parseFloat(m.qty) || 1.0;
      let pr = parseFloat(m.unit_price) || 0.0;
      const disc = parseFloat(m.discount_pct) || 0.0;
      if (Array.isArray(m.tiers) && m.tiers.length) {
        const [tp] = this.getTierPrice(m.tiers, qty);
        pr = tp;
      }
      const net = this.round2(pr * (1.0 - disc / 100.0));
      const isAnnual = m.item_type === 'Jaarlijks';
      const tot = this.round2(qty * net * (isAnnual ? years : 1.0));
      totalManualCost += tot;
      return { ...m, net_price: net, line_total: tot };
    });

    const totalAnnualHours = recurringExecutionMinutesPerYear / 60.0;
    const oneOffHours = oneOffExecutionMinutes / 60.0;
    const autoDaysPerYear = totalAnnualHours > 0 ? Math.ceil(totalAnnualHours / 8.0) : 0;
    const autoOneOffDays = oneOffHours > 0 ? Math.ceil(oneOffHours / 8.0) : 0;
    const autoDaysYear1 = autoDaysPerYear + autoOneOffDays;

    const summary = {
      contract_years: years,
      total_points: (points || []).length,
      total_products_cost: this.round2(totalProductsCost),
      total_manual_cost: this.round2(totalManualCost),
      grand_total_phase1: this.round2(totalProductsCost + totalManualCost),
      recurring_execution_minutes_per_year: this.round1(recurringExecutionMinutesPerYear),
      recurring_execution_hours_per_year: this.round2(totalAnnualHours),
      one_off_execution_minutes: this.round1(oneOffExecutionMinutes),
      one_off_execution_hours: this.round2(oneOffHours),
      time_calc_mode: 'line_total_v2',
      auto_days_per_year: autoDaysPerYear,
      auto_one_off_days: autoOneOffDays,
      auto_days_year1: autoDaysYear1,
      auto_oil_analyses_per_year: Math.trunc(recurringOilAnalysesPerYear),
      auto_one_off_analyses: Math.trunc(oneOffOilAnalyses),
      detected_tools: toolChecklist
    };

    return {
      contract_years: years,
      summary: summary,
      aggregated_products: aggregatedList,
      manual_items: processedManual,
      long_interval_tasks: evaluatedLongTasks,
      detected_tools: toolChecklist
    };
  },

  calculateFase2Proposal(dossierObj) {
    if (!dossierObj) return {};
    const settings = dossierObj.settings = dossierObj.settings || {};
    const years = Math.max(1, parseInt(settings.duration_years) || 3);
    const fase2 = dossierObj.fase2 = dossierObj.fase2 || {};
    const wh = fase2.work_hours = fase2.work_hours || {};

    let productsCost = parseFloat(dossierObj.ilac_calculation?.summary?.total_products_cost) || 0.0;
    const globalDisc = settings.global_discount_pct;
    const catDiscs = settings.category_discounts || {};

    let manualItems = [];
    if (Array.isArray(fase2.material_groups) && fase2.material_groups.length) {
      fase2.material_groups.forEach(g => manualItems.push(...(g.items || [])));
    } else {
      manualItems = dossierObj.ilac_calculation?.manual_items || [];
    }

    let hardwareCost = 0.0;
    for (const m of manualItems) {
      const qty = parseFloat(m.qty) || 1.0;
      const unitP = parseFloat(m.unit_price) || 0.0;
      const mCat = String(m.category || '').trim().toLowerCase();
      let mDisc = parseFloat(m.discount_pct) || 0.0;
      if (catDiscs && typeof catDiscs === 'object') {
        for (const [ck, cv] of Object.entries(catDiscs)) {
          if (cv !== null && cv !== undefined && String(cv).trim() !== '' && ck.trim().toLowerCase() === mCat) {
            mDisc = parseFloat(cv);
            break;
          }
        }
      } else if (globalDisc !== null && globalDisc !== undefined && parseFloat(globalDisc) > 0) {
        mDisc = parseFloat(globalDisc);
      }
      m.discount_pct = mDisc;
      const net = this.round2(unitP * (1.0 - mDisc / 100.0));
      m.net_price = net;
      const isAnnual = m.item_type === 'Jaarlijks';
      const lineTot = this.round2(qty * net * (isAnnual ? years : 1.0));
      m.line_total = lineTot;
      hardwareCost += lineTot;
    }
    hardwareCost = this.round2(hardwareCost);

    // Doorsmeren & Doorsmeertijd
    const doorsmerenList = fase2.doorsmeren || [];
    let doorsmerenTotal = 0.0;
    let doorsmerenHoursTotal = 0.0;
    const doorsmerenBreakdown = [];
    const aggProds = dossierObj.ilac_calculation?.aggregated_products || [];
    const aggMap = {};
    aggProds.forEach(ap => {
      const sp = parseFloat(ap.single_pass_hours) || 0.0;
      if (ap.combo_key) aggMap[ap.combo_key] = sp;
      if (ap.product_name && !(ap.product_name in aggMap)) aggMap[ap.product_name] = sp;
    });

    for (const item of doorsmerenList) {
      if (item.enabled) {
        const baseU = parseFloat(item.base_units) || 0.0;
        const mode = item.mode || 'units';
        const inp = parseFloat(item.input_val ?? item.value ?? 0) || 0.0;
        const extraU = mode === 'percentage' ? Math.ceil(baseU * (inp / 100.0)) : Math.ceil(inp);
        const uPrice = parseFloat(item.unit_price ?? item.base_unit_price) || 0.0;
        const lineCost = this.round2(extraU * uPrice);
        doorsmerenTotal += lineCost;

        const ckey = item.combo_key || item.product_name || '';
        const suggestedHrs = this.round2(aggMap[ckey] ?? aggMap[item.product_name || ''] ?? (parseFloat(item.suggested_hours) || 0.0));
        const isManualHrs = Boolean(item.is_manual_hours);
        const itemHrs = (isManualHrs && item.hours !== undefined && item.hours !== null) ? Math.max(0, this.round2(item.hours)) : suggestedHrs;
        doorsmerenHoursTotal += itemHrs;

        doorsmerenBreakdown.push({
          combo_key: item.combo_key,
          product_name: item.product_name,
          article_nr: item.article_nr || '-',
          packaging: item.packaging || item.packaging_desc || '',
          mode: mode,
          input_val: inp,
          base_units: baseU,
          extra_units: extraU,
          unit_price: uPrice,
          line_total: lineCost,
          suggested_hours: suggestedHrs,
          hours: itemHrs,
          is_manual_hours: isManualHrs
        });
      }
    }
    doorsmerenTotal = this.round2(doorsmerenTotal);
    const doorsmerenHours = this.round2(doorsmerenHoursTotal);

    const hourlyRatePartner = parseFloat(wh.hourly_rate_partner ?? 63.0);
    const surchargePct = parseFloat(wh.partner_surcharge_pct ?? 15.0);
    const partnerBilledRate = this.round2(hourlyRatePartner * (1.0 + surchargePct / 100.0));
    wh.partner_billed_rate = partnerBilledRate;
    const hoursPerDay = parseFloat(wh.hours_per_day) || 8.0;
    const doorsmerenDays = (doorsmerenHours > 0 && hoursPerDay > 0) ? Math.ceil(doorsmerenHours / hoursPerDay) : 0;

    const summary = dossierObj.ilac_calculation?.summary || {};
    const daysPerYear = (summary.auto_days_per_year != null && summary.auto_days_per_year > 0) ? parseFloat(summary.auto_days_per_year) : (parseFloat(wh.work_days_per_year) || 65);
    const autoOneOff = summary.auto_one_off_days ?? 0;
    let baseDaysY1 = daysPerYear + parseFloat(autoOneOff || 0);
    let auditOneOffDays = parseInt(autoOneOff || 0);
    if (summary.auto_days_year1 != null && summary.auto_days_year1 > 0) {
      baseDaysY1 = parseFloat(summary.auto_days_year1);
    } else {
      const prevDs = parseInt(wh.doorsmeren_days || 0);
      const rawY1 = parseFloat(wh.work_days_year1 ?? (daysPerYear + parseFloat(autoOneOff || 0)));
      baseDaysY1 = Math.max(daysPerYear, rawY1 - prevDs);
      auditOneOffDays = Math.max(0, Math.trunc(baseDaysY1 - daysPerYear));
    }

    const daysY1 = baseDaysY1 + doorsmerenDays;
    const oneOffDays = auditOneOffDays + doorsmerenDays;
    const analysesPerYear = summary.auto_oil_analyses_per_year != null ? parseFloat(summary.auto_oil_analyses_per_year) : (parseFloat(wh.oil_analyses_per_year) || 0);

    wh.work_days_year1 = Math.trunc(daysY1);
    wh.work_days_per_year = Math.trunc(daysPerYear);
    wh.audit_one_off_days = Math.trunc(auditOneOffDays);
    wh.doorsmeren_hours = doorsmerenHours;
    wh.doorsmeren_days = Math.trunc(doorsmerenDays);
    wh.one_off_days = Math.trunc(oneOffDays);
    wh.oil_analyses_per_year = Math.trunc(analysesPerYear);

    const totalDays = years > 1 ? (daysY1 + daysPerYear * (years - 1)) : daysY1;
    const totalPartnerHours = totalDays * hoursPerDay;
    let partnerHoursCost = this.round2(totalPartnerHours * partnerBilledRate);

    const km = parseFloat(wh.travel_km_per_day ?? 76.0);
    const kmRate = parseFloat(wh.travel_rate_per_km ?? 1.75);
    const travelCostPerDay = this.round2((km * kmRate) * (1.0 + surchargePct / 100.0));
    wh.travel_cost_per_day = travelCostPerDay;
    const totalTravelCost = this.round2(totalDays * travelCostPerDay);
    let totalExecutionCost = this.round2(partnerHoursCost + totalTravelCost);

    const doorsmerenPartnerHours = this.round1(doorsmerenDays * hoursPerDay);
    const doorsmerenLaborCost = this.round2(doorsmerenPartnerHours * partnerBilledRate);
    const doorsmerenTravelCost = this.round2(doorsmerenDays * travelCostPerDay);
    const doorsmerenExecutionCost = this.round2(doorsmerenLaborCost + doorsmerenTravelCost);

    // Management & Guidance ZONDER doorsmeer-uren
    const interflonRate = parseFloat(wh.interflon_hourly_rate ?? 110.0);
    const pmPct = parseFloat(wh.pm_pct ?? 15.0);
    const supPct = parseFloat(wh.supervision_pct ?? 10.0);
    const pmBaseDays = years > 1 ? (baseDaysY1 + daysPerYear * (years - 1)) : baseDaysY1;
    const pmBasePartnerHours = pmBaseDays * hoursPerDay;
    const pmHours = this.round1(pmBasePartnerHours * (pmPct / 100.0));
    const supHours = this.round1(pmBasePartnerHours * (supPct / 100.0));
    const managementCost = this.round2((pmHours + supHours) * interflonRate);

    const analysisPrice = parseFloat(wh.analysis_unit_price ?? 220.0);
    const analysesCost = this.round2(analysesPerYear * analysisPrice * years);
    const softwareAnnual = parseFloat(wh.software_license_annual ?? 1950.0);
    const softwareCost = this.round2(softwareAnnual * years);
    const trainingCost = parseFloat(wh.training_budget ?? 880.0);
    let totalServicesCost = this.round2(managementCost + analysesCost + softwareCost + trainingCost);

    let grandContractTotal = this.round2(productsCost + doorsmerenTotal + hardwareCost + totalExecutionCost + totalServicesCost);
    const totalMonths = years * 12;
    const baseMonthlyFee = totalMonths > 0 ? this.round2(grandContractTotal / totalMonths) : 0.0;

    // Indexation
    const indexation = dossierObj.indexation = dossierObj.indexation || { active: false, percentage: 0.0, type: 'general', log: [] };
    const logEntries = [...(indexation.log || [])].reverse();
    let indexedFee = baseMonthlyFee;
    for (const entry of logEntries) {
      if (entry.active === false) continue;
      const ePct = parseFloat(entry.percentage) || 0;
      if (ePct === 0) continue;
      const idxFactor = 1.0 + ePct / 100.0;
      entry.old_monthly_fee = this.round2(indexedFee);
      if ((entry.type || 'general') === 'general') {
        indexedFee = this.round2(indexedFee * idxFactor);
        grandContractTotal = this.round2(grandContractTotal * idxFactor);
        productsCost = this.round2(productsCost * idxFactor);
        partnerHoursCost = this.round2(partnerHoursCost * idxFactor);
        totalExecutionCost = this.round2(totalExecutionCost * idxFactor);
        totalServicesCost = this.round2(totalServicesCost * idxFactor);
      }
      entry.new_monthly_fee = this.round2(indexedFee);
    }

    // Surcharge
    const surcharge = dossierObj.temporary_surcharge || {};
    const surchActive = Boolean(surcharge.active);
    const surchPct = surchActive ? (parseFloat(surcharge.percentage) || 5.0) : 0.0;
    const surchName = surcharge.name || 'Grondstoffentoeslag Olie (Straat van Hormuz)';
    const surchCats = surcharge.categories || ['Olien ', 'Food Olien', 'Vetten', 'Food Vetten'];
    let surchargeTotal = 0.0, surchargeMonthly = 0.0;
    if (surchActive && surchPct > 0) {
      let applicableCost = aggProds.filter(p => surchCats.includes(p.category)).reduce((s, p) => s + (parseFloat(p.line_total) || 0), 0);
      if (applicableCost === 0) applicableCost = productsCost;
      surchargeTotal = this.round2(applicableCost * (surchPct / 100.0));
      surchargeMonthly = totalMonths > 0 ? this.round2(surchargeTotal / totalMonths) : 0.0;
    }

    const finalMonthlyFee = this.round2(indexedFee + surchargeMonthly);
    const proposalSummary = {
      contract_years: years,
      contract_months: totalMonths,
      products_total: productsCost,
      products_annual: this.round2(productsCost / years),
      doorsmeren_total: doorsmerenTotal,
      doorsmeren_hours: doorsmerenHours,
      doorsmeren_days: Math.trunc(doorsmerenDays),
      doorsmeren_partner_hours: doorsmerenPartnerHours,
      doorsmeren_labor_cost: doorsmerenLaborCost,
      doorsmeren_travel_cost: doorsmerenTravelCost,
      doorsmeren_execution_cost: doorsmerenExecutionCost,
      doorsmeren_breakdown: doorsmerenBreakdown,
      hardware_total: hardwareCost,
      hardware_annual: this.round2(hardwareCost / years),
      work_days_year1: Math.trunc(daysY1),
      work_days_per_year: Math.trunc(daysPerYear),
      audit_one_off_days: Math.trunc(auditOneOffDays),
      one_off_days: Math.trunc(oneOffDays),
      total_work_days: Math.trunc(totalDays),
      partner_hours: totalPartnerHours,
      partner_hours_cost: partnerHoursCost,
      travel_days: totalDays,
      travel_total_cost: totalTravelCost,
      total_execution_cost: totalExecutionCost,
      pm_hours: pmHours,
      sup_hours: supHours,
      management_cost: managementCost,
      analyses_cost: analysesCost,
      analyses_per_year: Math.trunc(analysesPerYear),
      software_cost: softwareCost,
      training_cost: trainingCost,
      total_services_cost: totalServicesCost,
      grand_contract_total: grandContractTotal,
      base_monthly_fee: indexedFee,
      surcharge_monthly: surchargeMonthly,
      surcharge_total: surchargeTotal,
      total_monthly_fee: finalMonthlyFee,
      monthly_fee: finalMonthlyFee,
      surcharge_active: surchActive,
      surcharge_name: surchName,
      surcharge_percentage: surchPct,
      indexation_active: Boolean(indexation.active),
      indexation_percentage: parseFloat(indexation.percentage) || 0.0,
      indexation_type: indexation.type || 'general'
    };

    fase2.proposal_summary = proposalSummary;
    if (!dossierObj.tracking?.is_active) {
      settings.fee_per_month = finalMonthlyFee;
    }
    return proposalSummary;
  }
};

const isCloudMode = !window.location.port || window.location.hostname.includes('github.io') || window.location.protocol === 'file:';
let db = null;

const { createApp, ref, computed, onMounted, nextTick } = Vue;

const app = createApp({

  setup() {

    // =========================================================================

    // STATE: PORTAL, HIERARCHY, SEARCH & ARCHIVE

    // =========================================================================

    const currentView = ref('clients_portal'); // 'clients_portal' or 'calculation_phase1'

    const activePortalTab = ref('active'); // 'active' or 'archive'

    const hierarchy = ref({});

    const customerMeta = ref({});

    const archiveData = ref({ customers: [], departments: [], contracts: [] });

    const toastMessage = ref('');

    // Collapsible & Search

    const portalSearchQuery = ref('');

    const expandedCustomers = ref({}); // customerName: bool (default collapsed)

    // Selected contract context

    const selectedCustomer = ref('');

    const selectedDepartment = ref('');

    const selectedContract = ref('');

    const dossier = ref(null);

    const loadingDossier = ref(false);

    // Active Phase: 'phase1' (Audit & Productcalculatie) or 'phase2' (Contractvoorstel & Werkuren)

    const activePhase = ref('phase1');

    // Security

    // App Authentication Gate
    const isAuthenticated = ref(false);
    const loginPassword = ref('');
    const showLoginPassword = ref(false);
    const loginError = ref(false);
    const loginErrorMessage = ref('');
    const loginLoading = ref(false);
    const rememberMe = ref(true);

    const isUnlocked = ref(false);

    const showPasswordModal = ref(false);

    const inputPassword = ref('');

    const passwordError = ref(false);

    // Modals for Creation (3 Levels, NO fee, NO preset years)

    const showCreateCustomerModal = ref(false);

    const newCustomerName = ref('');

    const showCreateDeptModal = ref(false);

    const newDeptCustomer = ref('');

    const newDeptName = ref('');

    const showCreateContractModal = ref(false);

    const newContractCustomer = ref('');

    const newContractDept = ref('');

    const newContractName = ref('');

    // Rename Modal (Customer, Department, Contract)

    const showRenameModal = ref(false);

    const renameTarget = ref({ level: '', customer: '', department: '', contract_name: '', current_name: '', new_name: '' });

    const renamingItem = ref(false);

    const renameError = ref('');

    // Archive / Permanent Delete Confirmation Modal

    const showDeleteConfirmModal = ref(false);

    const deleteTarget = ref({ level: '', customer: '', department: '', contract_name: '' });

    const deletingItem = ref(false);

    // Clear calculation modal

    const showClearCalcModal = ref(false);

    const clearingCalc = ref(false);

    // =========================================================================

    // STATE: FASE 1 & FASE 2

    // =========================================================================

    const activeFase1Tab = ref('aggregated'); // 'aggregated', 'points', 'pricelist', 'renewal'

    const calcYears = ref(3);

    const uploadingILAC = ref(false);

    const uploadingPriceList = ref(false);

    const uploadingLogo = ref(false);

    const savingCalc = ref(false);

    // Filters for points and pricelist

    const pointsSearch = ref('');

    const pointsDeptFilter = ref('all');

    const priceSearch = ref('');

    const priceCategoryFilter = ref('all');

    // Dynamische Materiaalgroepen in Fase 2

    const activeMaterialGroupId = ref('grp_default');

    // Versiebeheer (Fase 2 Afronding & Fase 3)

    const showVersionModal = ref(false);

    const versionForm = ref({ tag: '', note: '' });

    const savingVersion = ref(false);

    const selectedProposalVersion = ref('current');

    // Fase 3: Voorstel & Waardepropositie Modals & State

    const editSectionModal = ref({

      show: false,

      key: '',

      title: '',

      content: '',

      isLegal: false

    });

    const showMetadataModal = ref(false);

    // Custom Pricelist Articles

    const showAddCustomArticleModal = ref(false);

    const customArticleForm = ref({

      article_nr: '',

      product_name: '',

      category: 'Maatwerk',

      packaging: 'stuks',

      content: '1 stuks',

      unit_price: 0.0,

      discount_pct: 0.0

    });

    // Material Modal in Fase 2 (Hardware, Tools, Manual items)

    const showAddMaterialModal = ref(false);

    const materialMode = ref('pricelist'); // 'pricelist' or 'custom'

    const materialPricelistSearch = ref('');

    const selectedPricelistItem = ref(null);

    const materialForm = ref({

      article_nr: '',

      description: '',

      category: 'Hardware & Tools',

      unit: 'stuks',

      qty: 1,

      unit_price: 0.0,

      discount_pct: 0.0,

      item_type: 'Eenmalig',

      notes: ''

    });

    // Fase 2 Work Hours Form

    const workHoursForm = ref({

      hourly_rate_partner: 63.0,

      partner_surcharge_pct: 15.0,

      travel_km_per_day: 76.0,

      travel_rate_per_km: 1.75,

      travel_cost_per_day: 152.95,

      work_days_year1: 87,

      work_days_per_year: 65,

      hours_per_day: 8.0,

      pm_pct: 15.0,

      supervision_pct: 10.0,

      interflon_hourly_rate: 110.0,

      oil_analyses_per_year: 0,

      analysis_unit_price: 220.0,

      software_license_annual: 1950.0,

      training_budget: 880.0

    });

    const savingWorkHours = ref(false);

    // Renewal Concept (preserved)

    const renewalForm = ref({

      elapsed_years: 3,

      renewal_years: 3,

      executed_tasks: []

    });

    const generatingRenewal = ref(false);

    // =========================================================================

    // TOAST HELPER & FORMATTERS

    // =========================================================================

    const showToast = (msg, duration = 3000) => {

      toastMessage.value = msg;

      setTimeout(() => {

        toastMessage.value = '';

      }, duration);

    };

    const formatCurrency = (num) => formatNum(num);

    const formatNum = (num) => {

      if (num === undefined || num === null || isNaN(num)) return '0,00';

      return Number(num).toLocaleString('nl-BE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

    };

    // =========================================================================

    // API CALLS: HIERARCHY & ARCHIVE

    // =========================================================================

    const fetchHierarchy = async () => {
      if (isCloudMode) {
        try {
          const [docs, metaDocs] = await Promise.all([
            CloudDB.getCollection('dossiers'),
            CloudDB.getCollection('customer_meta')
          ]);
          const logoByCust = {};
          (metaDocs || []).forEach(m => {
            const cName = m.customer || m._id;
            if (cName && m.logo_url) logoByCust[cName] = m.logo_url;
          });
          const newHierarchy = {};
          const newMeta = {};
          docs.forEach((fields) => {
            if (fields.archived === true || fields.archived === 'true') return;
            const cust = fields.customer;
            const dept = fields.department;
            const con = fields.contract_name;
            if (!cust || !dept || !con) return;
            newMeta[cust] = {
              customer: cust,
              has_logo: !!logoByCust[cust],
              logo_url: logoByCust[cust] || null,
              initials: cust.substring(0, 2).toUpperCase()
            };
            if (!newHierarchy[cust]) newHierarchy[cust] = {};
            if (!newHierarchy[cust][dept]) newHierarchy[cust][dept] = [];
            newHierarchy[cust][dept].push({
              contract_name: con,
              status: fields.status || 'Concept',
              is_active: (fields.status === 'Actief'),
              prices_frozen: fields.prices_frozen !== undefined ? fields.prices_frozen : (fields.status === 'Actief'),
              duration_years: parseInt(fields.duration_years || 3, 10),
              total_points: parseInt(fields.total_points || 0, 10),
              has_ilac: parseInt(fields.total_points || 0, 10) > 0,
              has_pricelist: true,
              fee_per_month: 0.0,
              tracking_active: (fields.status === 'Actief')
            });
          });
          hierarchy.value = newHierarchy;
          customerMeta.value = newMeta;
          return;
        } catch (err) {
          console.error("Cloud fetchHierarchy error:", err);
          return;
        }
      }
      try {
        const res = await fetch('/api/hierarchy');
        if (res.ok) {
          const data = await res.json();
          if (data.hierarchy !== undefined) {
            hierarchy.value = data.hierarchy;
            customerMeta.value = data.customer_meta || {};
          } else {
            hierarchy.value = data;
            customerMeta.value = {};
          }
        }
      } catch (err) {
        console.error('Fout bij ophalen hiërarchie:', err);
      }
    };

    const fetchArchive = async () => {

      if (isCloudMode) {
        try {
          const docs = await CloudDB.getCollection('dossiers');
          const contracts = [];
          docs.forEach(fields => {
            if (fields.archived === true || fields.archived === 'true') {
              contracts.push({
                customer: fields.customer,
                department: fields.department,
                contract_name: fields.contract_name,
                archived_at: fields.archived_at || ''
              });
            }
          });
          archiveData.value = { customers: [], departments: [], contracts };
        } catch (e) {
          archiveData.value = { customers: [], departments: [], contracts: [] };
        }
        return;
      }

      try {

        const res = await fetch('/api/archive');

        if (res.ok) {

          archiveData.value = await res.json();

        }

      } catch (err) {

        console.error('Fout bij ophalen archief:', err);

      }

    };

    // =========================================================================

    // EXPAND / COLLAPSE ALL CUSTOMERS

    // =========================================================================

    const toggleCustomerExpand = (customer) => {

      expandedCustomers.value[customer] = !expandedCustomers.value[customer];

    };

    const isCustomerExpanded = (customer) => {

      return !!expandedCustomers.value[customer];

    };

    const expandAllCustomers = () => {

      const all = {};

      Object.keys(hierarchy.value).forEach(k => {

        all[k] = true;

      });

      expandedCustomers.value = all;

    };

    const collapseAllCustomers = () => {

      expandedCustomers.value = {};

    };

    // Filtered customers based on search

    const filteredCustomersList = computed(() => {

      const q = portalSearchQuery.value.trim().toLowerCase();

      const custs = Object.keys(hierarchy.value);

      if (!q) return custs;

      return custs.filter(c => {

        if (c.toLowerCase().includes(q)) return true;

        const depts = hierarchy.value[c] || {};

        for (const [deptName, contracts] of Object.entries(depts)) {

          if (deptName.toLowerCase().includes(q)) return true;

          if (contracts && contracts.some(con => con.contract_name.toLowerCase().includes(q))) {

            return true;

          }

        }

        return false;

      });

    });

    const getCustomerContractCount = (customer) => {

      const depts = hierarchy.value[customer] || {};

      let total = 0;

      for (const list of Object.values(depts)) {

        if (Array.isArray(list)) total += list.length;

      }

      return total;

    };

    // Customer Logo Upload

    const uploadCustomerLogo = async (customer, event) => {

      const file = event.target.files[0];

      if (!file) return;

      const formData = new FormData();

      formData.append('file', file);

      uploadingLogo.value = true;

      if (isCloudMode) {
        try {
          const dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = (ev) => {
              const img = new Image();
              img.onload = () => {
                const maxDim = 200;
                const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
                const canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.round(img.width * scale));
                canvas.height = Math.max(1, Math.round(img.height * scale));
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                resolve(canvas.toDataURL('image/png'));
              };
              img.onerror = reject;
              img.src = ev.target.result;
            };
            reader.onerror = reject;
            reader.readAsDataURL(file);
          });
          await CloudDB.setDoc('customer_meta', customer, {
            customer,
            has_logo: true,
            logo_url: dataUrl
          });
          if (customerMeta.value[customer]) {
            customerMeta.value[customer].has_logo = true;
            customerMeta.value[customer].logo_url = dataUrl;
          }
          if (dossier.value && dossier.value.customer === customer) {
            dossier.value.customer_logo_url = dataUrl;
          }
          showToast(`Logo voor ${customer} succesvol opgeslagen!`);
        } catch (err) {
          console.error('Cloud logo upload error:', err);
          alert('Fout bij opslaan logo in de cloud.');
        } finally {
          uploadingLogo.value = false;
          event.target.value = '';
        }
        return;
      }

      try {

        const res = await fetch(`/api/customer/${encodeURIComponent(customer)}/logo`, {

          method: 'POST',

          body: formData

        });

        const data = await res.json();

        if (res.ok) {

          showToast(`Logo voor ${customer} succesvol opgeslagen!`);

          if (customerMeta.value[customer]) {

            customerMeta.value[customer].has_logo = true;

            customerMeta.value[customer].logo_url = data.logo_url;

          }

          if (dossier.value && dossier.value.customer === customer) {

            dossier.value.customer_logo_url = data.logo_url;

          }

          await fetchHierarchy();

      await fetchGlobalPriceList();

      await fetchStandardPackages();

      await fetchSuiteSettings();

        } else {

          alert(data.error || 'Fout bij uploaden logo');

        }

      } catch (err) {

        alert('Netwerkfout bij uploaden logo');

      } finally {

        uploadingLogo.value = false;

        event.target.value = '';

      }

    };

    // Password unlock

    const unlockSystem = async () => {

      passwordError.value = false;

      if (isCloudMode) {

        const val = (inputPassword.value || '').trim();

        const valid = ['1nt3rfl0n', 'laas2026', 'Interflon2026'];

        if (valid.includes(val)) {

          isUnlocked.value = true;

          showPasswordModal.value = false;

          inputPassword.value = '';

          showToast('Beheerdersmodus ontgrendeld');

          return;

        } else {

          passwordError.value = true;

          return;

        }

      }

      try {

        const res = await fetch('/api/verify_password', {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({ password: inputPassword.value })

        });

        if (res.ok) {

          isUnlocked.value = true;

          showPasswordModal.value = false;

          inputPassword.value = '';

          showToast('Beheerdersmodus ontgrendeld');

        } else {

          passwordError.value = true;

        }

      } catch (err) {

        passwordError.value = true;

      }

    };

    const lockSystem = () => {

      isUnlocked.value = false;

      showToast('Beheerdersmodus vergrendeld');

    };

    const loginApp = async () => {
      loginLoading.value = true;
      loginError.value = false;
      loginErrorMessage.value = '';
      const val = (loginPassword.value || '').trim();
      if (!val) {
        loginError.value = true;
        loginErrorMessage.value = 'Voer een wachtwoord in';
        loginLoading.value = false;
        return;
      }

      if (isCloudMode) {
        const valid = ['1nt3rfl0n', 'laas2026', 'Interflon2026'];
        if (valid.includes(val)) {
          isAuthenticated.value = true;
          isUnlocked.value = true;
          if (rememberMe.value) {
            localStorage.setItem('laas_authenticated', 'true');
          } else {
            sessionStorage.setItem('laas_authenticated', 'true');
          }
          loginPassword.value = '';
          loginLoading.value = false;
          showToast('Succesvol aangemeld bij L.A.A.S. Suite', 'success');
          await loadInitialAppData();
          return;
        } else {
          loginError.value = true;
          loginErrorMessage.value = 'Onjuist wachtwoord. Probeer het opnieuw.';
          loginLoading.value = false;
          return;
        }
      }

      try {
        const res = await fetch('/api/verify_password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: val })
        });
        if (res.ok) {
          isAuthenticated.value = true;
          isUnlocked.value = true;
          if (rememberMe.value) {
            localStorage.setItem('laas_authenticated', 'true');
          } else {
            sessionStorage.setItem('laas_authenticated', 'true');
          }
          loginPassword.value = '';
          loginLoading.value = false;
          showToast('Succesvol aangemeld bij L.A.A.S. Suite', 'success');
          await loadInitialAppData();
        } else {
          loginError.value = true;
          loginErrorMessage.value = 'Onjuist wachtwoord. Probeer het opnieuw.';
          loginLoading.value = false;
        }
      } catch (err) {
        loginError.value = true;
        loginErrorMessage.value = 'Netwerkfout bij inloggen.';
        loginLoading.value = false;
      }
    };

    const logoutApp = () => {
      isAuthenticated.value = false;
      isUnlocked.value = false;
      initialDataLoaded.value = false;
      sessionStorage.removeItem('laas_authenticated');
      localStorage.removeItem('laas_authenticated');
      loginPassword.value = '';
      loginError.value = false;
      showToast('U bent succesvol uitgelogd');
    };

    // Creation helpers

    const openCreateCustomer = () => {

      newCustomerName.value = '';

      showCreateCustomerModal.value = true;

    };

    const submitCreateCustomer = async () => {

      if (!newCustomerName.value.trim()) return;

      if (isCloudMode) {
        const cust = newCustomerName.value.trim();
        if (!hierarchy.value[cust]) hierarchy.value[cust] = {};
        customerMeta.value[cust] = { customer: cust, has_logo: false, logo_url: null, initials: cust.substring(0, 2).toUpperCase() };
        showCreateCustomerModal.value = false;
        showToast(`Klant '${cust}' toegevoegd (maak nu een afdeling en contract aan om op te slaan).`);
        return;
      }

      try {

        const res = await fetch('/api/customer/create', {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({ customer: newCustomerName.value.trim() })

        });

        if (res.ok) {

          showToast(`Klant '${newCustomerName.value.trim()}' succesvol aangemaakt!`);

          showCreateCustomerModal.value = false;

          await fetchHierarchy();

      await fetchGlobalPriceList();

      await fetchStandardPackages();

      await fetchSuiteSettings();

        } else {

          const err = await res.json();

          alert(err.error || 'Fout bij aanmaken klant');

        }

      } catch (e) {

        alert('Netwerkfout bij aanmaken klant');

      }

    };

    const openCreateDept = (customer = '') => {

      newDeptCustomer.value = customer || Object.keys(hierarchy.value)[0] || '';

      newDeptName.value = '';

      showCreateDeptModal.value = true;

    };

    const submitCreateDept = async () => {

      if (!newDeptCustomer.value || !newDeptName.value.trim()) return;

      if (isCloudMode) {
        const cust = newDeptCustomer.value;
        const dept = newDeptName.value.trim();
        if (!hierarchy.value[cust]) hierarchy.value[cust] = {};
        if (!hierarchy.value[cust][dept]) hierarchy.value[cust][dept] = [];
        showCreateDeptModal.value = false;
        showToast(`Afdeling '${dept}' aangemaakt onder ${cust}!`);
        return;
      }

      try {

        const res = await fetch('/api/department/create', {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({ customer: newDeptCustomer.value, department: newDeptName.value.trim() })

        });

        if (res.ok) {

          showToast(`Afdeling '${newDeptName.value.trim()}' aangemaakt onder ${newDeptCustomer.value}!`);

          showCreateDeptModal.value = false;

          await fetchHierarchy();

      await fetchGlobalPriceList();

      await fetchStandardPackages();

      await fetchSuiteSettings();

        } else {

          const err = await res.json();

          alert(err.error || 'Fout bij aanmaken afdeling');

        }

      } catch (e) {

        alert('Netwerkfout bij aanmaken afdeling');

      }

    };

    const openCreateContract = (customer = '', department = '') => {

      newContractCustomer.value = customer || Object.keys(hierarchy.value)[0] || '';

      const depts = Object.keys(hierarchy.value[newContractCustomer.value] || {});

      newContractDept.value = department || depts[0] || '';

      newContractName.value = '';

      showCreateContractModal.value = true;

    };

    const submitCreateContract = async () => {
      if (!newContractCustomer.value || !newContractDept.value || !newContractName.value.trim()) {
        alert('Gelieve alle velden in te vullen.');
        return;
      }
      if (isCloudMode) {
        try {
          const cust = newContractCustomer.value;
          const dept = newContractDept.value;
          const con = newContractName.value.trim();
          const docId = `${cust}__${dept}__${con}`.replace(/[\/\s]/g, '_');
          const emptyDossier = {
            customer: cust,
            department: dept,
            contract_name: con,
            status: 'Concept',
            prices_frozen: false,
            total_points: 0,
            duration_years: 3,
            settings: { duration_years: 3 },
            ilac_calculation: { points: [], aggregated_products: [] },
            fase2: { work_hours: { hourly_rate_partner: 63.0, travel_cost_per_day: 152.95, work_days_year1: 87 } },
            tracking: { deliveries: [], hours_records: [], monthly_fees: [], audit_notes: [] }
          };
          await CloudDB.setDoc('dossiers', docId, {
            customer: cust,
            department: dept,
            contract_name: con,
            status: 'Concept',
            duration_years: 3,
            total_points: 0,
            prices_frozen: false,
            dossier_json: JSON.stringify(emptyDossier)
          });
          showToast(`Contract '${con}' succesvol aangemaakt!`, 'success');
          showCreateContractModal.value = false;
          await fetchHierarchy();
          await openContract(cust, dept, con);
        } catch (e) {
          console.error("Cloud create contract error:", e);
          alert('Fout bij aanmaken contract: ' + e.message);
        }
        return;
      }
      try {
        const res = await fetch('/api/contract/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            customer: newContractCustomer.value,
            department: newContractDept.value,
            contract_name: newContractName.value.trim()
          })
        });
        if (res.ok) {
          showToast(`Contract '${newContractName.value.trim()}' succesvol aangemaakt!`);
          showCreateContractModal.value = false;
          await fetchHierarchy();
          await fetchGlobalPriceList();
          await fetchStandardPackages();
          await fetchSuiteSettings();
          await openContract(newContractCustomer.value, newContractDept.value, newContractName.value.trim());
        } else {
          const err = await res.json();
          alert(err.error || 'Fout bij aanmaken contract');
        }
      } catch (e) {
        alert('Netwerkfout bij aanmaken contract');
      }
    };

    // Archive & Delete

    const archiveContract = async (customer, department, contract_name) => {
      if (!confirm(`Contract '${contract_name}' archiveren?`)) return;
      if (isCloudMode) {
        try {
          const docId = CloudDB.makeDocId(customer, department, contract_name);
          await CloudDB.updateDoc('dossiers', docId, { archived: true, archived_at: new Date().toISOString() });
          showToast(`Contract '${contract_name}' verplaatst naar Archief.`);
          await fetchHierarchy();
          await fetchArchive();
        } catch (e) {
          alert('Fout bij archiveren contract in cloud: ' + (e.message || e));
        }
        return;
      }
      try {
        const res = await fetch('/api/archive/item', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ level: 'contract', customer, department, contract_name })
        });
        if (res.ok) {
          showToast(`Contract '${contract_name}' verplaatst naar Archief.`);
          await fetchHierarchy();
          await fetchGlobalPriceList();
          await fetchStandardPackages();
          await fetchSuiteSettings();
          await fetchArchive();
        }
      } catch (e) {
        alert('Fout bij archiveren contract');
      }
    };

    const archiveDepartment = async (customer, department) => {
      if (!confirm(`Afdeling '${department}' en alle onderliggende contracten archiveren?`)) return;
      if (isCloudMode) {
        try {
          const docs = await CloudDB.getCollection('dossiers');
          const targets = docs.filter(d => d.customer === customer && d.department === department && d.contract_name);
          await Promise.all(targets.map(d => CloudDB.updateDoc('dossiers', d._id || CloudDB.makeDocId(d.customer, d.department, d.contract_name), { archived: true, archived_at: new Date().toISOString() })));
          showToast(`Afdeling '${department}' verplaatst naar Archief.`);
          await fetchHierarchy();
          await fetchArchive();
        } catch (e) {
          alert('Fout bij archiveren afdeling in cloud: ' + (e.message || e));
        }
        return;
      }
      try {
        const res = await fetch('/api/archive/item', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ level: 'department', customer, department })
        });
        if (res.ok) {
          showToast(`Afdeling '${department}' verplaatst naar Archief.`);
          await fetchHierarchy();
          await fetchGlobalPriceList();
          await fetchStandardPackages();
          await fetchSuiteSettings();
          await fetchArchive();
        }
      } catch (e) {
        alert('Fout bij archiveren afdeling');
      }
    };

    const archiveCustomer = async (customer) => {
      if (!confirm(`Klant '${customer}' en alle onderliggende afdelingen archiveren?`)) return;
      if (isCloudMode) {
        try {
          const docs = await CloudDB.getCollection('dossiers');
          const targets = docs.filter(d => d.customer === customer && d.contract_name);
          await Promise.all(targets.map(d => CloudDB.updateDoc('dossiers', d._id || CloudDB.makeDocId(d.customer, d.department, d.contract_name), { archived: true, archived_at: new Date().toISOString() })));
          showToast(`Klant '${customer}' verplaatst naar Archief.`);
          await fetchHierarchy();
          await fetchArchive();
        } catch (e) {
          alert('Fout bij archiveren klant in cloud: ' + (e.message || e));
        }
        return;
      }
      try {
        const res = await fetch('/api/archive/item', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ level: 'customer', customer })
        });
        if (res.ok) {
          showToast(`Klant '${customer}' verplaatst naar Archief.`);
          await fetchHierarchy();
          await fetchGlobalPriceList();
          await fetchStandardPackages();
          await fetchSuiteSettings();
          await fetchArchive();
        }
      } catch (e) {
        alert('Fout bij archiveren klant');
      }
    };

    const restoreArchivedItem = async (level, customer, department = null, contract_name = null) => {
      if (isCloudMode) {
        try {
          const docs = await CloudDB.getCollection('dossiers');
          const targets = docs.filter(d => {
            if (d.customer !== customer) return false;
            if (level === 'department' && d.department !== department) return false;
            if (level === 'contract' && (d.department !== department || d.contract_name !== contract_name)) return false;
            return true;
          });
          await Promise.all(targets.map(d => CloudDB.updateDoc('dossiers', d._id || CloudDB.makeDocId(d.customer, d.department, d.contract_name), { archived: false })));
          showToast(`${level.toUpperCase()} succesvol hersteld naar actieve lijst!`);
          await fetchHierarchy();
          await fetchArchive();
        } catch (e) {
          alert('Fout bij herstellen uit archief in cloud: ' + (e.message || e));
        }
        return;
      }
      try {
        const res = await fetch('/api/restore/item', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ level, customer, department, contract_name })
        });
        if (res.ok) {
          showToast(`${level.toUpperCase()} succesvol hersteld naar actieve lijst!`);
          await fetchHierarchy();
          await fetchGlobalPriceList();
          await fetchStandardPackages();
          await fetchSuiteSettings();
          await fetchArchive();
        }
      } catch (e) {
        alert('Fout bij herstellen uit archief');
      }
    };

    const confirmPermanentDelete = (level, customer, department = null, contract_name = null) => {
      if (!isUnlocked.value) {
        showPasswordModal.value = true;
        showToast('Beheerderswachtwoord vereist om items definitief te wissen');
        return;
      }
      deleteTarget.value = { level, customer, department, contract_name };
      showDeleteConfirmModal.value = true;
    };

    const executePermanentDelete = async () => {
      deletingItem.value = true;
      if (isCloudMode) {
        try {
          const { level, customer, department, contract_name } = deleteTarget.value || {};
          const docs = await CloudDB.getCollection('dossiers');
          const targets = docs.filter(d => {
            if (d.customer !== customer) return false;
            if (level === 'department' && d.department !== department) return false;
            if (level === 'contract' && (d.department !== department || d.contract_name !== contract_name)) return false;
            return true;
          });
          for (const d of targets) {
            const docId = d._id || CloudDB.makeDocId(d.customer, d.department, d.contract_name);
            await CloudDB.deleteDoc('dossiers', docId);
            await CloudDB.deleteDoc('dossier_points', docId);
          }
          showToast(`Definitief verwijderd uit de cloud.`);
          showDeleteConfirmModal.value = false;
          await fetchArchive();
        } catch (e) {
          alert('Fout bij definitief verwijderen in cloud: ' + (e.message || e));
        } finally {
          deletingItem.value = false;
        }
        return;
      }
      try {
        const res = await fetch('/api/archive/permanent_delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(deleteTarget.value)
        });
        if (res.ok) {
          showToast(`Definitief verwijderd van schijf.`);
          showDeleteConfirmModal.value = false;
          await fetchArchive();
        } else {
          const err = await res.json();
          alert(err.error || 'Fout bij definitief verwijderen');
        }
      } catch (e) {
        alert('Netwerkfout bij definitief verwijderen');
      } finally {
        deletingItem.value = false;
      }
    };

    const openRenameModal = (level, customer, department = null, contract_name = null) => {

      if (!isUnlocked.value) {

        showPasswordModal.value = true;

        showToast('Beheerderswachtwoord vereist om benamingen aan te passen');

        return;

      }

      let currentName = '';

      if (level === 'customer') currentName = customer;

      else if (level === 'department') currentName = department;

      else if (level === 'contract') currentName = contract_name;

      renameError.value = '';

      renameTarget.value = {

        level,

        customer,

        department: department || '',

        contract_name: contract_name || '',

        current_name: currentName,

        new_name: currentName

      };

      showRenameModal.value = true;

    };

    const executeRename = async () => {

      const target = renameTarget.value;

      const trimmedNew = (target.new_name || '').trim();

      if (!trimmedNew) {

        renameError.value = 'Naam mag niet leeg zijn.';

        return;

      }

      if (trimmedNew === target.current_name) {

        renameError.value = 'De nieuwe naam is hetzelfde als de huidige naam.';

        return;

      }

      renamingItem.value = true;

      renameError.value = '';

      if (isCloudMode) {
        try {
          const docs = await CloudDB.getCollection('dossiers');
          const targets = docs.filter(d => {
            if (d.customer !== target.customer) return false;
            if (target.level === 'department' && d.department !== target.department) return false;
            if (target.level === 'contract' && (d.department !== target.department || d.contract_name !== target.contract_name)) return false;
            return true;
          });
          for (const d of targets) {
            const oldId = d._id || CloudDB.makeDocId(d.customer, d.department, d.contract_name);
            const newCust = target.level === 'customer' ? trimmedNew : d.customer;
            const newDept = target.level === 'department' ? trimmedNew : d.department;
            const newCon = target.level === 'contract' ? trimmedNew : d.contract_name;
            const newId = CloudDB.makeDocId(newCust, newDept, newCon);
            let dJson = {};
            try { dJson = d.dossier_json ? JSON.parse(d.dossier_json) : {}; } catch (err) { dJson = {}; }
            dJson.customer = newCust;
            dJson.department = newDept;
            dJson.contract_name = newCon;
            if (dJson.settings) {
              dJson.settings.customer = newCust;
              dJson.settings.department = newDept;
              dJson.settings.contract_name = newCon;
            }
            const ptsDoc = await CloudDB.getDoc('dossier_points', oldId);
            await CloudDB.setDoc('dossiers', newId, {
              ...d,
              customer: newCust,
              department: newDept,
              contract_name: newCon,
              dossier_json: JSON.stringify(dJson),
              updated_at: new Date().toISOString()
            });
            if (ptsDoc) {
              await CloudDB.setDoc('dossier_points', newId, ptsDoc);
              if (newId !== oldId) await CloudDB.deleteDoc('dossier_points', oldId);
            }
            if (newId !== oldId) await CloudDB.deleteDoc('dossiers', oldId);
          }
          showToast(`${target.level.toUpperCase()} succesvol hernoemd naar '${trimmedNew}'!`);
          showRenameModal.value = false;
          await fetchHierarchy();
        } catch (e) {
          renameError.value = 'Fout bij hernoemen in cloud: ' + (e.message || e);
        } finally {
          renamingItem.value = false;
        }
        return;
      }

      try {

        const res = await fetch('/api/hierarchy/rename', {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({

            level: target.level,

            customer: target.customer,

            department: target.department || null,

            contract_name: target.contract_name || null,

            new_name: trimmedNew

          })

        });

        const data = await res.json();

        if (res.ok) {

          showToast(`${target.level.toUpperCase()} succesvol hernoemd naar '${trimmedNew}'!`);

          showRenameModal.value = false;

          // If current open dossier was affected, update context

          if (dossier.value) {

            if (target.level === 'customer' && selectedCustomer.value === target.customer) {

              selectedCustomer.value = trimmedNew;

              dossier.value.customer = trimmedNew;

              if (dossier.value.settings) dossier.value.settings.customer = trimmedNew;

            } else if (target.level === 'department' && selectedCustomer.value === target.customer && selectedDepartment.value === target.department) {

              selectedDepartment.value = trimmedNew;

              dossier.value.department = trimmedNew;

              if (dossier.value.settings) dossier.value.settings.department = trimmedNew;

            } else if (target.level === 'contract' && selectedCustomer.value === target.customer && selectedDepartment.value === target.department && selectedContract.value === target.contract_name) {

              selectedContract.value = trimmedNew;

              dossier.value.contract_name = trimmedNew;

              if (dossier.value.settings) dossier.value.settings.contract_name = trimmedNew;

            }

          }

          await fetchHierarchy();

      await fetchGlobalPriceList();

      await fetchStandardPackages();

      await fetchSuiteSettings();

        } else {

          renameError.value = data.error || 'Fout bij hernoemen.';

        }

      } catch (e) {

        renameError.value = 'Netwerkfout bij hernoemen.';

      } finally {

        renamingItem.value = false;

      }

    };

    // =========================================================================

    // =========================================================================

    // OPEN CONTRACT DOSSIER & SYNC

    // =========================================================================

    const recalculateAndSaveCloudDossier = async (savePoints = false) => {
      if (!dossier.value) return;
      if (!globalPriceList.value?.items?.length) {
        await fetchGlobalPriceList();
      }
      const settings = dossier.value.settings = dossier.value.settings || {};
      const ilacCalc = dossier.value.ilac_calculation = dossier.value.ilac_calculation || {};
      const pts = ilacCalc.points || [];
      const plItems = (dossier.value.price_list?.items?.length ? dossier.value.price_list.items : globalPriceList.value?.items) || [];

      if (pts.length > 0) {
        const calcRes = ClientIlacEngine.calculateIlacRequirements(pts, {
          contract_years: settings.duration_years || calcYears.value || 3,
          pricelist_items: plItems,
          manual_items: ilacCalc.manual_items || [],
          gram_per_pompslag: settings.gram_per_pompslag ?? 1.5,
          ml_per_second: settings.ml_per_second ?? 1.0,
          packaging_overrides: dossier.value.packaging_overrides || {},
          units_overrides: dossier.value.units_overrides || {},
          tier_overrides: dossier.value.tier_overrides || {},
          global_discount_pct: settings.global_discount_pct,
          category_discounts: settings.category_discounts || {},
          manual_product_overrides: dossier.value.manual_product_overrides || {}
        });
        ilacCalc.contract_years = calcRes.contract_years;
        ilacCalc.summary = calcRes.summary;
        ilacCalc.aggregated_products = calcRes.aggregated_products;
        ilacCalc.long_interval_tasks = calcRes.long_interval_tasks;
        ilacCalc.detected_tools = calcRes.detected_tools;
      }

      ClientIlacEngine.calculateFase2Proposal(dossier.value);
      if (dossier.value.fase2?.work_hours) {
        workHoursForm.value = { ...workHoursForm.value, ...dossier.value.fase2.work_hours };
      }
      await CloudDB.saveDossierFull(
        selectedCustomer.value,
        selectedDepartment.value,
        selectedContract.value,
        dossier.value,
        savePoints
      );
    };

    const openContract = async (customer, department, contract_name) => {
      selectedCustomer.value = customer;
      selectedDepartment.value = department;
      selectedContract.value = contract_name;
      loadingDossier.value = true;
      if (isCloudMode) {
        try {
          const docId = `${customer}__${department}__${contract_name}`.replace(/[\/\s]/g, '_');
          const docData = await CloudDB.getDoc('dossiers', docId);
          if (docData) {
            let dJson = {};
            if (docData.dossier_json) {
              try { dJson = JSON.parse(docData.dossier_json); } catch (e) { dJson = docData; }
            } else {
              dJson = docData;
            }
            try {
              const ptsDoc = await CloudDB.getDoc('dossier_points', docId);
              if (ptsDoc && ptsDoc.points_json) {
                dJson.ilac_calculation = dJson.ilac_calculation || {};
                dJson.ilac_calculation.points = JSON.parse(ptsDoc.points_json || '[]');
              }
            } catch (e) {
              console.warn("Could not load companion points:", e);
            }
            dossier.value = dJson;
            const ptsLoaded = dJson.ilac_calculation?.points || [];
            const sumLoaded = dJson.ilac_calculation?.summary || {};
            const aggLoaded = dJson.ilac_calculation?.aggregated_products || [];
            if (ptsLoaded.length > 0 && (sumLoaded.time_calc_mode !== 'line_total_v2' || (aggLoaded.length > 0 && !('single_pass_hours' in aggLoaded[0])))) {
              try {
                await recalculateAndSaveCloudDossier(false);
              } catch (syncErr) {
                console.warn("Auto-sync Cloud dossier warning:", syncErr);
              }
            }
            calcYears.value = dJson.settings?.duration_years || 3;
            activePhase.value = 'phase1';
            activeFase1Tab.value = 'aggregated';
            if (dJson.fase2 && dJson.fase2.work_hours) {
              workHoursForm.value = { ...workHoursForm.value, ...dJson.fase2.work_hours };
            }
            currentView.value = 'calculation_phase1';
            loadingDossier.value = false;
            return;
          } else {
            alert('Contractdossier niet gevonden in Cloud database.');
            loadingDossier.value = false;
            return;
          }
        } catch (err) {
          console.error("Cloud openContract error:", err);
          alert('Fout bij laden van dossier via Cloud: ' + err.message);
          loadingDossier.value = false;
          return;
        }
      }
      try {
        const res = await fetch(`/api/dossier/${encodeURIComponent(customer)}/${encodeURIComponent(department)}/${encodeURIComponent(contract_name)}`);
        if (res.ok) {
          const data = await res.json();
          dossier.value = data;
          calcYears.value = data.settings?.duration_years || 3;
          activePhase.value = 'phase1';
          activeFase1Tab.value = 'aggregated';
          if (data.fase2 && data.fase2.work_hours) {
            workHoursForm.value = { ...workHoursForm.value, ...data.fase2.work_hours };
          }
          currentView.value = 'calculation_phase1';
        } else {
          alert('Kon dossier niet laden.');
        }
      } catch (err) {
        alert('Fout bij ophalen van contractdossier.');
      } finally {
        loadingDossier.value = false;
      }
    };

    const backToPortal = async () => {

      currentView.value = 'clients_portal';

      dossier.value = null;

      activePhase.value = 'phase1';

      await fetchHierarchy();

      await fetchGlobalPriceList();

      await fetchStandardPackages();

      await fetchSuiteSettings();

    };

    // =========================================================================

    // PRICE LIST STATE: UPLOAD VS RENEW

    // =========================================================================

    const hasPriceList = computed(() => {

      return !!(dossier.value && dossier.value.price_list && Array.isArray(dossier.value.price_list.items) && dossier.value.price_list.items.length > 0);

    });

    const priceListBtnText = computed(() => {

      return hasPriceList.value ? 'Prijslijst vernieuwen' : 'Prijslijst uploaden';

    });

    const onPriceListFileChange = async (event) => {

      const file = event.target.files[0];

      if (!file || !dossier.value) return;

      if (isCloudMode) {
        uploadingPriceList.value = true;
        try {
          const buf = await file.arrayBuffer();
          const parsed = ClientIlacEngine.parsePriceListWorkbook(buf, file.name);
          dossier.value.price_list = {
            ...parsed,
            uploaded_at: new Date().toISOString()
          };
          globalPriceList.value = dossier.value.price_list;
          await CloudDB.setDoc('settings', 'global_pricelist', {
            name: 'global_pricelist',
            data_json: JSON.stringify(dossier.value.price_list),
            updated_at: new Date().toISOString()
          });
          await recalculateAndSaveCloudDossier(false);
          showToast(`Prijslijst (${parsed.total_items} artikelen) succesvol verwerkt!`);
        } catch (err) {
          console.error('Cloud pricelist parse error:', err);
          alert('Fout bij verwerken prijslijst: ' + (err.message || err));
        } finally {
          uploadingPriceList.value = false;
          event.target.value = '';
        }
        return;
      }

      const formData = new FormData();

      formData.append('file', file);

      uploadingPriceList.value = true;

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/pricelist/upload`, {

          method: 'POST',

          body: formData

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

          showToast(data.message || 'Prijslijst succesvol verwerkt!');

        } else {

          alert(data.error || 'Fout bij inlezen prijslijst');

        }

      } catch (err) {

        alert('Netwerkfout bij uploaden prijslijst');

      } finally {

        uploadingPriceList.value = false;

        event.target.value = '';

      }

    };

    // =========================================================================

    // ILAC-AUDIT UPLOAD & CLEAR CALCULATION

    // =========================================================================

    const onILACFileChange = async (event) => {

      const file = event.target.files[0];

      if (!file || !dossier.value) return;

      if (isCloudMode) {
        uploadingILAC.value = true;
        try {
          const settings = dossier.value.settings || {};
          const buf = await file.arrayBuffer();
          const parsed = ClientIlacEngine.parseIlacWorkbook(
            buf,
            file.name,
            settings.gram_per_pompslag ?? 1.5,
            settings.ml_per_second ?? 1.0
          );
          if (!parsed.points || parsed.points.length === 0) {
            alert('Geen geldige smeerpunten gevonden in dit Excel-bestand. Controleer de kolomnamen.');
            return;
          }
          dossier.value.ilac_calculation = {
            ...(dossier.value.ilac_calculation || {}),
            filename: parsed.filename,
            uploaded_at: new Date().toISOString(),
            task_categories: parsed.task_categories,
            points: parsed.points
          };
          await recalculateAndSaveCloudDossier(true);
          await fetchHierarchy();
          showToast(`ILAC-audit succesvol geanalyseerd (${parsed.total_points} onderhoudsregels)!`);
        } catch (err) {
          console.error('Cloud ILAC upload error:', err);
          alert('Fout bij analyseren ILAC bestand: ' + (err.message || err));
        } finally {
          uploadingILAC.value = false;
          event.target.value = '';
        }
        return;
      }

      const formData = new FormData();

      formData.append('file', file);

      uploadingILAC.value = true;

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/ilac/upload`, {

          method: 'POST',

          body: formData

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

          showToast(data.message || 'ILAC-audit succesvol geanalyseerd!');

        } else {

          alert(data.error || 'Fout bij analyseren ILAC bestand');

        }

      } catch (err) {

        alert('Netwerkfout bij analyseren ILAC bestand');

      } finally {

        uploadingILAC.value = false;

        event.target.value = '';

      }

    };

    const confirmClearCalculation = async () => {

      if (!dossier.value) return;

      clearingCalc.value = true;

      if (isCloudMode) {
        try {
          dossier.value.ilac_calculation = {
            points: [],
            aggregated_products: [],
            manual_items: [],
            long_interval_tasks: [],
            detected_tools: [],
            summary: { total_points: 0, total_products_cost: 0 }
          };
          dossier.value.packaging_overrides = {};
          dossier.value.units_overrides = {};
          dossier.value.tier_overrides = {};
          if (dossier.value.fase2) dossier.value.fase2.doorsmeren = [];
          ClientIlacEngine.calculateFase2Proposal(dossier.value);
          await CloudDB.saveDossierFull(selectedCustomer.value, selectedDepartment.value, selectedContract.value, dossier.value, true);
          await fetchHierarchy();
          showClearCalcModal.value = false;
          showToast('Calculatie en audit succesvol leeggemaakt!');
        } catch (e) {
          console.error('Cloud clear calc error:', e);
          alert('Fout bij leegmaken calculatie: ' + (e.message || e));
        } finally {
          clearingCalc.value = false;
        }
        return;
      }

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/ilac/clear`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' }

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

          showClearCalcModal.value = false;

          showToast('Calculatie en audit succesvol leeggemaakt!');

        } else {

          alert(data.error || 'Fout bij leegmaken calculatie');

        }

      } catch (e) {

        alert('Netwerkfout bij leegmaken calculatie');

      } finally {

        clearingCalc.value = false;

      }

    };

    const changeContractYears = async (years) => {

      if (!dossier.value || calcYears.value === years) return;

      calcYears.value = years;

      savingCalc.value = true;

      if (isCloudMode) {
        try {
          dossier.value.settings = dossier.value.settings || {};
          dossier.value.settings.duration_years = years;
          dossier.value.settings.total_months = years * 12;
          await recalculateAndSaveCloudDossier(false);
          showToast(`Calculatie realtime herberekend voor ${years} jaar!`);
        } catch (err) {
          console.error('Cloud changeContractYears error:', err);
        } finally {
          savingCalc.value = false;
        }
        return;
      }

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/ilac/recalculate`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({ contract_years: years })

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

          if (data.dossier.fase2 && data.dossier.fase2.work_hours) {

            workHoursForm.value = { ...workHoursForm.value, ...data.dossier.fase2.work_hours };

          }

          showToast(`Calculatie realtime herberekend voor ${years} jaar!`);

        }

      } catch (err) {

        console.error('Fout bij herberekenen looptijd:', err);

      } finally {

        savingCalc.value = false;

      }

    };

    const overrideProductPackaging = async (prodOrName, articleNr) => {

      if (!dossier.value) return;

      let comboKey = null;

      let prodName = prodOrName;

      let toolName = null;

      if (typeof prodOrName === 'object' && prodOrName !== null) {

        comboKey = prodOrName.combo_key || null;

        prodName = prodOrName.product_name;

        toolName = prodOrName.tool || null;

      }

      if (isCloudMode) {
        try {
          const pOv = dossier.value.packaging_overrides = dossier.value.packaging_overrides || {};
          const key = comboKey || (toolName ? `${prodName}___${toolName}` : prodName);
          pOv[key] = articleNr;
          await recalculateAndSaveCloudDossier(false);
          showToast(`Verpakking voor ${prodName} bijgewerkt!`);
        } catch (e) {
          console.error('Cloud packaging override error:', e);
          alert('Fout bij aanpassen verpakking: ' + (e.message || e));
        }
        return;
      }

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/product/packaging_override`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({

            combo_key: comboKey,

            product_name: prodName,

            tool: toolName,

            article_nr: articleNr

          })

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

          showToast(`Verpakking voor ${prodName} bijgewerkt!`);

        } else {

          alert(data.error || 'Fout bij aanpassen verpakking');

        }

      } catch (e) {

        alert('Netwerkfout bij aanpassen verpakking');

      }

    };

    const isProductIncomplete = (prod) => {
      if (!prod) return false;
      if (prod.is_missing_article) return true;
      if (!prod.article_nr || prod.article_nr === '-' || prod.article_nr === '') return true;
      if (!prod.packaging || prod.packaging === 'Standaard verpakking' || prod.packaging === 'Geen bestaande verpakking') return true;
      if (prod.base_unit_price === 0 || !prod.base_unit_price) return true;
      return false;
    };

    const showManualProductModal = ref(false);
    const editingManualProduct = ref(null);
    const manualProductForm = ref({
      article_nr: '',
      packaging: '',
      unit_price: 0,
      discount_pct: 0
    });

    const openManualProductEditModal = (prod) => {
      if (!prod) return;
      editingManualProduct.value = prod;
      manualProductForm.value = {
        article_nr: (prod.article_nr && prod.article_nr !== '-') ? prod.article_nr : '',
        packaging: (prod.packaging && prod.packaging !== 'Standaard verpakking') ? prod.packaging : '',
        unit_price: prod.base_unit_price || 0,
        discount_pct: prod.discount_pct || 0
      };
      showManualProductModal.value = true;
    };

    const closeManualProductModal = () => {
      showManualProductModal.value = false;
      editingManualProduct.value = null;
    };

    const saveManualProductOverride = async () => {
      if (!editingManualProduct.value || !dossier.value) return;
      const prod = editingManualProduct.value;
      const payload = {
        combo_key: prod.combo_key || null,
        product_name: prod.product_name,
        tool: prod.tool || null,
        article_nr: manualProductForm.value.article_nr,
        packaging: manualProductForm.value.packaging,
        unit_price: parseFloat(manualProductForm.value.unit_price) || 0,
        discount_pct: parseFloat(manualProductForm.value.discount_pct) || 0
      };

      if (isCloudMode) {
        const mOverrides = dossier.value.manual_product_overrides = dossier.value.manual_product_overrides || {};
        const key = payload.combo_key || (payload.tool ? `${payload.product_name}___${payload.tool}` : payload.product_name);
        mOverrides[key] = {
          article_nr: payload.article_nr,
          packaging: payload.packaging,
          unit_price: payload.unit_price,
          discount_pct: payload.discount_pct
        };
        if (payload.product_name) mOverrides[payload.product_name] = mOverrides[key];

        prod.article_nr = payload.article_nr;
        prod.packaging = payload.packaging;
        prod.base_unit_price = payload.unit_price;
        prod.discount_pct = payload.discount_pct;
        prod.net_unit_price = Math.round(payload.unit_price * (1.0 - payload.discount_pct / 100.0) * 100) / 100;
        prod.line_total = Math.round((prod.packages_needed || prod.packs_needed || 1) * prod.net_unit_price * 100) / 100;
        prod.is_missing_article = false;
        prod.is_manual_product = true;

        if (dossier.value.ilac_calculation?.aggregated_products) {
          let sumCost = 0;
          dossier.value.ilac_calculation.aggregated_products.forEach(p => {
            sumCost += (p.line_total || 0);
          });
          if (dossier.value.ilac_calculation.summary) {
            dossier.value.ilac_calculation.summary.total_products_cost = Math.round(sumCost * 100) / 100;
          }
        }

        try {
          await recalculateAndSaveCloudDossier(false);
        } catch (e) {
          console.warn("Could not save to CloudDB", e);
        }
        closeManualProductModal();
        showToast(`Product ${prod.product_name} handmatig bijgewerkt!`);
        return;
      }

      try {
        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/product/manual_override`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (res.ok) {
          dossier.value = data.dossier;
          closeManualProductModal();
          showToast(`Product ${prod.product_name} handmatig bijgewerkt!`);
        } else {
          alert(data.error || 'Fout bij opslaan handmatige gegevens');
        }
      } catch (e) {
        alert('Netwerkfout bij opslaan handmatige productgegevens');
      }
    };

    const updateItemDiscount = async (artNr, discountPct) => {

      if (!dossier.value) return;

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/pricelist/item_discount`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({ article_nr: artNr, discount_pct: discountPct })

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

          showToast(`Korting (${discountPct}%) toegepast op artikel ${artNr}!`);

        }

      } catch (err) {

        console.error('Fout bij bijwerken korting:', err);

      }

    };

    // =========================================================================

    // FASE 2: MANUAL MATERIALS & HARDWARE

    // =========================================================================

    const filteredPriceListForMaterial = computed(() => {

      const q = materialPricelistSearch.value.trim().toLowerCase();

      const items = (dossier.value && dossier.value.price_list && dossier.value.price_list.items) || [];

      if (!q) return items.slice(0, 40);

      return items.filter(it => {

        return (it.article_nr && it.article_nr.toLowerCase().includes(q)) ||

               (it.product_name && it.product_name.toLowerCase().includes(q)) ||

               (it.description && it.description.toLowerCase().includes(q)) ||

               (it.category && it.category.toLowerCase().includes(q));

      }).slice(0, 40);

    });

    // =========================================================================

    // CALCULATION & CONTRACT SETTINGS (TANDWIELICOONTJE)

    // =========================================================================

    const showCalcSettingsModal = ref(false);

    const savingCalcSettings = ref(false);

    const calcSettingsTab = ref('partner'); // 'partner', 'management', 'services', 'conversion'

    // Standard categories for category discounts

    const standardCategoriesList = ref([

      'Oliën',

      'Food Oliën',

      'Vetten',

      'Food Vetten',

      'Reinigers',

      'Hardware & Tools',

      'Hulpmaterialen',

      'Automatic lubrication',

      'Diensten'

    ]);

    // Vergeet-mij-niet Tools Checklist State

    const toolChecklist = ref({});

    const filteredDetectedTools = computed(() => {

      if (!detectedTools.value || !detectedTools.value.length) return [];

      return detectedTools.value.filter(t => {

        const n = (t.tool_name || '').toLowerCase();

        return !n.includes('spuitbus') && !n.includes('aerosol') && !n.includes('spray');

      });

    });

    const completedToolsCount = computed(() => {

      return filteredDetectedTools.value.filter(t => toolChecklist.value[t.tool_name]).length;

    });

    // Manual Units Override & Full-Box Rounding

    const updatingUnits = ref(false);

    const updateProductUnits = async (prod, unitsVal) => {

      if (!selectedContract.value || !prod) return;

      const val = parseInt(unitsVal);

      if (isNaN(val) || val < 1) {

        showToast('Vul een geldig aantal units in (minimaal 1)');

        return;

      }

      if (isCloudMode) {
        try {
          updatingUnits.value = true;
          const uOv = dossier.value.units_overrides = dossier.value.units_overrides || {};
          const key = prod.combo_key || prod.product_name;
          uOv[key] = val;
          await recalculateAndSaveCloudDossier(false);
          showToast(`Aantal units aangepast naar ${val}`);
        } catch (e) {
          showToast('Fout bij aanpassen units');
        } finally {
          updatingUnits.value = false;
        }
        return;
      }

      try {

        updatingUnits.value = true;

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/product/units_override`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({

            combo_key: prod.combo_key,

            product_name: prod.product_name,

            tool: prod.tool,

            units: val

          })

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

          showToast(`Aantal units aangepast naar ${val}`);

        } else {

          showToast(data.error || 'Fout bij aanpassen units');

        }

      } catch (e) {

        showToast('Netwerkfout bij aanpassen units');

      } finally {

        updatingUnits.value = false;

      }

    };

    const roundProductUnits = (prod, boxSize, direction) => {

      const currentUnits = parseInt(prod.packages_needed || prod.packs_needed) || 1;

      let newUnits = currentUnits;

      if (direction === 'up') {

        newUnits = Math.ceil(currentUnits / boxSize) * boxSize;

        if (newUnits <= currentUnits) newUnits += boxSize;

      } else {

        newUnits = Math.floor(currentUnits / boxSize) * boxSize;

        if (newUnits >= currentUnits) newUnits -= boxSize;

        if (newUnits < 1) newUnits = 1;

      }

      updateProductUnits(prod, newUnits);

    };

    const resetProductUnits = async (prod) => {

      if (!selectedContract.value || !prod) return;

      if (isCloudMode) {
        try {
          updatingUnits.value = true;
          if (dossier.value.units_overrides) {
            delete dossier.value.units_overrides[prod.combo_key];
            delete dossier.value.units_overrides[prod.product_name];
          }
          await recalculateAndSaveCloudDossier(false);
          showToast('Automatisch berekende hoeveelheid hersteld');
        } finally {
          updatingUnits.value = false;
        }
        return;
      }

      try {

        updatingUnits.value = true;

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/product/units_override`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({

            combo_key: prod.combo_key,

            product_name: prod.product_name,

            tool: prod.tool,

            units: null

          })

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

          showToast('Automatisch berekende hoeveelheid hersteld');

        } else {

          showToast(data.error || 'Fout bij herstellen units');

        }

      } catch (e) {

        showToast('Netwerkfout bij herstellen units');

      } finally {

        updatingUnits.value = false;

      }

    };

    // Manual Staffel Tier Override

    const applyManualTier = async (item, minQty) => {

      if (!selectedContract.value || !item) return;

      if (isCloudMode) {
        const tOv = dossier.value.tier_overrides = dossier.value.tier_overrides || {};
        tOv[item.combo_key || item.product_name] = minQty;
        await recalculateAndSaveCloudDossier(false);
        if (selectedStaffelItem.value) {
          selectedStaffelItem.value.active_tier_min = minQty;
          selectedStaffelItem.value.is_manual_tier = true;
        }
        showToast(`Staffeltrap ${minQty}+ succesvol toegepast`);
        return;
      }

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/product/tier_override`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({

            combo_key: item.combo_key,

            product_name: item.product_name,

            tool: item.tool,

            tier_min: minQty

          })

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

          if (selectedStaffelItem.value) {

            selectedStaffelItem.value.active_tier_min = minQty;

            selectedStaffelItem.value.is_manual_tier = true;

          }

          showToast(`Staffeltrap ${minQty}+ succesvol toegepast`);

        } else {

          showToast(data.error || 'Fout bij instellen staffeltrap');

        }

      } catch (e) {

        showToast('Netwerkfout bij instellen staffeltrap');

      }

    };

    const resetManualTier = async (item) => {

      if (!selectedContract.value || !item) return;

      if (isCloudMode) {
        if (dossier.value.tier_overrides) {
          delete dossier.value.tier_overrides[item.combo_key];
          delete dossier.value.tier_overrides[item.product_name];
        }
        await recalculateAndSaveCloudDossier(false);
        if (selectedStaffelItem.value) {
          selectedStaffelItem.value.is_manual_tier = false;
        }
        showToast('Automatische staffel hersteld');
        return;
      }

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/product/tier_override`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({

            combo_key: item.combo_key,

            product_name: item.product_name,

            tool: item.tool,

            auto: true

          })

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

          if (selectedStaffelItem.value) {

            selectedStaffelItem.value.is_manual_tier = false;

          }

          showToast('Automatische staffel hersteld');

        } else {

          showToast(data.error || 'Fout bij herstellen staffel');

        }

      } catch (e) {

        showToast('Netwerkfout bij herstellen staffel');

      }

    };

    const calcSettingsForm = ref({

      duration_years: 3,

      gram_per_pompslag: 1.5,

      ml_per_second: 1.0,

      global_discount_pct: 0.0,

      category_discounts: {},

      work_hours: {

        work_days_year1: 87,

        work_days_per_year: 65,

        hours_per_day: 8.0,

        hourly_rate_partner: 63.0,

        partner_surcharge_pct: 15.0,

        travel_cost_per_day: 152.95,

        travel_km_per_day: 76.0,

        travel_rate_per_km: 1.75,

        pm_pct: 15.0,

        supervision_pct: 10.0,

        interflon_hourly_rate: 110.0,

        oil_analyses_per_year: 0,

        analysis_unit_price: 220.0,

        software_license_annual: 1950.0,

        training_budget: 880.0

      }

    });

    const openCalcSettingsModal = () => {

      if (!isUnlocked.value) {

        showPasswordModal.value = true;

        showToast('Beheerderswachtwoord vereist om calculatie-instellingen te openen');

        return;

      }

      if (!dossier.value) return;

      const s = dossier.value.settings || {};

      const wh = (dossier.value.fase2 && dossier.value.fase2.work_hours) || {};

      calcSettingsForm.value = {

        duration_years: s.duration_years || 3,

        gram_per_pompslag: s.gram_per_pompslag !== undefined ? s.gram_per_pompslag : 1.5,

        ml_per_second: s.ml_per_second !== undefined ? s.ml_per_second : 1.0,

        global_discount_pct: s.global_discount_pct !== undefined ? s.global_discount_pct : 0.0,

        category_discounts: { ...(s.category_discounts || {}) },

        work_hours: {

          work_days_year1: wh.work_days_year1 !== undefined ? wh.work_days_year1 : 87,

          work_days_per_year: wh.work_days_per_year !== undefined ? wh.work_days_per_year : 65,

          hours_per_day: wh.hours_per_day !== undefined ? wh.hours_per_day : 8.0,

          hourly_rate_partner: wh.hourly_rate_partner !== undefined ? wh.hourly_rate_partner : 63.0,

          partner_surcharge_pct: wh.partner_surcharge_pct !== undefined ? wh.partner_surcharge_pct : 15.0,

          travel_cost_per_day: wh.travel_cost_per_day !== undefined ? wh.travel_cost_per_day : 152.95,

          travel_km_per_day: wh.travel_km_per_day !== undefined ? wh.travel_km_per_day : 76.0,

          travel_rate_per_km: wh.travel_rate_per_km !== undefined ? wh.travel_rate_per_km : 1.75,

          pm_pct: wh.pm_pct !== undefined ? wh.pm_pct : 15.0,

          supervision_pct: wh.supervision_pct !== undefined ? wh.supervision_pct : 10.0,

          interflon_hourly_rate: wh.interflon_hourly_rate !== undefined ? wh.interflon_hourly_rate : 110.0,

          oil_analyses_per_year: wh.oil_analyses_per_year !== undefined ? wh.oil_analyses_per_year : 0,

          analysis_unit_price: wh.analysis_unit_price !== undefined ? wh.analysis_unit_price : 220.0,

          software_license_annual: (wh.software_license_annual && parseFloat(wh.software_license_annual) > 0) ? parseFloat(wh.software_license_annual) : 1950.0,

          training_budget: wh.training_budget !== undefined ? wh.training_budget : 880.0

        }

      };

      showCalcSettingsModal.value = true;

    };

    const updateTravelFromKm = () => {

      const km = parseFloat(calcSettingsForm.value.work_hours.travel_km_per_day) || 0;

      const rate = parseFloat(calcSettingsForm.value.work_hours.travel_rate_per_km) || 0;

      calcSettingsForm.value.work_hours.travel_cost_per_day = Math.round(km * rate * 100) / 100;

    };

    const resetCalcSettingsToDefaults = () => {

      if (!confirm('Standaard benchmark parameters (Kenny Umicore calculatiemodel) herstellen?')) return;

      calcSettingsForm.value = {

        duration_years: 3,

        gram_per_pompslag: 1.5,

        ml_per_second: 1.0,

        work_hours: {

          work_days_year1: 87,

          work_days_per_year: 65,

          hours_per_day: 8.0,

          hourly_rate_partner: 63.0,

          partner_surcharge_pct: 15.0,

          travel_cost_per_day: 152.95,

          travel_km_per_day: 76.0,

          travel_rate_per_km: 1.75,

          pm_pct: 15.0,

          supervision_pct: 10.0,

          interflon_hourly_rate: 110.0,

          oil_analyses_per_year: 0,

          analysis_unit_price: 220.0,

          software_license_annual: 1950.0,

          training_budget: 880.0

        }

      };

    };

    const settingsPreview = computed(() => {

      const wh = calcSettingsForm.value.work_hours || {};

      const years = parseInt(calcYears.value) || 3;

      const y1 = parseFloat(dossier.value?.fase2?.work_hours?.work_days_year1 || 0);

      const yOther = parseFloat(dossier.value?.fase2?.work_hours?.work_days_per_year || 0);

      const totalDays = y1 + (yOther * Math.max(0, years - 1));

      const hoursPerDay = parseFloat(wh.hours_per_day) || 8;

      const totalPartnerHours = totalDays * hoursPerDay;

      const partnerRate = (parseFloat(wh.hourly_rate_partner) || 0) * (1.0 + (parseFloat(wh.partner_surcharge_pct) || 0) / 100.0);

      const partnerCost = totalPartnerHours * partnerRate;

      const travelCost = totalDays * (parseFloat(wh.travel_cost_per_day) || 0);

      const executionTotal = partnerCost + travelCost;

      const interflonRate = parseFloat(wh.interflon_hourly_rate) || 110;

      const pmBaseDays = Math.max(0, totalDays - (parseFloat(dossier.value?.fase2?.work_hours?.doorsmeren_days) || 0));

      const pmBasePartnerHours = pmBaseDays * hoursPerDay;

      const pmHours = pmBasePartnerHours * ((parseFloat(wh.pm_pct) || 0) / 100.0);

      const supHours = pmBasePartnerHours * ((parseFloat(wh.supervision_pct) || 0) / 100.0);

      const mgmtCost = (pmHours + supHours) * interflonRate;

      const analysesCost = (parseFloat(wh.oil_analyses_per_year) || 0) * (parseFloat(wh.analysis_unit_price) || 0) * years;

      const softwareCost = (parseFloat(wh.software_license_annual) || 0) * years;

      const trainingCost = parseFloat(wh.training_budget) || 0;

      const servicesTotal = mgmtCost + analysesCost + softwareCost + trainingCost;

      return {

        totalDays,

        totalPartnerHours,

        executionTotal,

        pmHours,

        supHours,

        mgmtCost,

        servicesTotal

      };

    });

    const saveCalcSettings = async () => {
      if (!dossier.value) return;
      if (!isUnlocked.value) {
        showPasswordModal.value = true;
        showToast('Beheerderswachtwoord vereist om instellingen op te slaan');
        return;
      }
      savingCalcSettings.value = true;
      if (isCloudMode) {
        try {
          dossier.value.settings = { ...dossier.value.settings, ...calcSettingsForm.value };
          if (calcSettingsForm.value.work_hours) {
            dossier.value.fase2 = dossier.value.fase2 || {};
            dossier.value.fase2.work_hours = { ...(dossier.value.fase2.work_hours || {}), ...calcSettingsForm.value.work_hours };
          }
          calcYears.value = dossier.value.settings?.duration_years || 3;
          await recalculateAndSaveCloudDossier(false);
          showCalcSettingsModal.value = false;
          showToast('Calculatie- en tariefparameters succesvol bijgewerkt!', 'success');
        } catch (e) {
          console.error("Cloud saveCalcSettings error:", e);
          alert('Fout bij opslaan via cloud: ' + e.message);
        } finally {
          savingCalcSettings.value = false;
        }
        return;
      }
      try {
        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/settings/save`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(calcSettingsForm.value)
        });
        const data = await res.json();
        if (res.ok) {
          dossier.value = data.dossier;
          calcYears.value = data.dossier.settings?.duration_years || 3;
          if (data.dossier.fase2 && data.dossier.fase2.work_hours) {
            workHoursForm.value = { ...workHoursForm.value, ...data.dossier.fase2.work_hours };
          }
          showCalcSettingsModal.value = false;
          showToast('Calculatie- en tariefparameters succesvol bijgewerkt!');
        } else {
          alert(data.error || 'Fout bij opslaan instellingen');
        }
      } catch (e) {
        alert('Netwerkfout bij opslaan instellingen');
      } finally {
        savingCalcSettings.value = false;
      }
    };

    const saveFase2WorkHours = async () => {
      if (!dossier.value) return;
      savingWorkHours.value = true;
      if (isCloudMode) {
        try {
          dossier.value.fase2 = dossier.value.fase2 || {};
          dossier.value.fase2.work_hours = { ...(dossier.value.fase2.work_hours || {}), ...workHoursForm.value };
          await recalculateAndSaveCloudDossier(false);
          showToast('Werkuren en contractvoorstel succesvol opgeslagen!', 'success');
        } catch (e) {
          console.error("Cloud save work hours error:", e);
          alert('Fout bij opslaan uren: ' + e.message);
        } finally {
          savingWorkHours.value = false;
        }
        return;
      }
      try {
        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/fase2/save`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ work_hours: workHoursForm.value })
        });
        const data = await res.json();
        if (res.ok) {
          dossier.value = data.dossier;
          showToast('Werkuren en contractvoorstel succesvol opgeslagen!');
        } else {
          alert(data.error || 'Fout bij opslaan werkuren');
        }
      } catch (e) {
        alert('Netwerkfout bij opslaan werkuren');
      } finally {
        savingWorkHours.value = false;
      }
    };

    // Active version snapshot for Fase 3 version selection

    const activeVersionSnapshot = computed(() => {

      if (!dossier.value || !selectedProposalVersion.value || selectedProposalVersion.value === 'current') {

        return null;

      }

      return (dossier.value.versions || []).find(v => v.version_tag === selectedProposalVersion.value) || null;

    });

    // Live computed proposal summary in frontend (dynamically switches when version snapshot selected)

    const proposalSummary = computed(() => {

      if (activeVersionSnapshot.value) {

        return activeVersionSnapshot.value.fase2_proposal_summary || activeVersionSnapshot.value.summary || {};

      }

      if (!dossier.value) {

        return {

          products_total: 0,

          hardware_total: 0,

          total_execution_cost: 0,

          partner_hours_cost: 0,

          travel_total_cost: 0,

          total_services_cost: 0,

          management_cost: 0,

          grand_contract_total: 0,

          monthly_fee: 0

        };

      }

      return (dossier.value.fase2 && dossier.value.fase2.proposal_summary) || {};

    });

    const proposalMaterialGroups = computed(() => {

      if (activeVersionSnapshot.value && activeVersionSnapshot.value.material_groups) {

        return activeVersionSnapshot.value.material_groups;

      }

      return materialGroups.value;

    });

    // =========================================================================

    // DYNAMISCHE CATEGORIEEN & MATERIAALGROEPEN (FASE 2)

    // =========================================================================

    const availableMaterialCategories = computed(() => {

      const cats = new Set();

      (priceListItems.value || []).forEach(item => {

        if (item && item.category && String(item.category).trim()) {

          cats.add(String(item.category).trim());

        }

      });

      const core = [

        'Hardware & Tools',

        'Interflon hardware',

        'Hulpmaterialen onderdelen',

        'Smeerapparatuur',

        'Single Point Lubricators / Pulsarlube',

        'Tools - Opslag - Kleurcodering',

        'Voorraadbeheer - Inrichting',

        'Olieanalyse',

        'Diensten & Software',

        'Maatwerk'

      ];

      core.forEach(c => cats.add(c));

      return Array.from(cats).sort();

    });

    const materialGroups = computed({

      get: () => {

        if (!dossier.value) return [];

        if (!dossier.value.fase2) dossier.value.fase2 = {};

        if (!dossier.value.fase2.material_groups || dossier.value.fase2.material_groups.length === 0) {

          const initItems = dossier.value.ilac_calculation?.manual_items || [];

          dossier.value.fase2.material_groups = [

            {

              id: 'grp_default',

              title: 'Hardware, Tools & Extra Materialen',

              items: initItems

            }

          ];

        }

        return dossier.value.fase2.material_groups;

      },

      set: (val) => {

        if (dossier.value && dossier.value.fase2) {

          dossier.value.fase2.material_groups = val;

        }

      }

    });

    const saveMaterialGroupsToBackend = async () => {

      if (!dossier.value) return;

      if (isCloudMode) {
        try {
          dossier.value.fase2 = dossier.value.fase2 || {};
          dossier.value.fase2.material_groups = materialGroups.value;
          const allManual = [];
          (materialGroups.value || []).forEach(g => allManual.push(...(g.items || [])));
          dossier.value.fase2.manual_items = allManual;
          if (dossier.value.ilac_calculation) dossier.value.ilac_calculation.manual_items = allManual;
          await recalculateAndSaveCloudDossier(false);
        } catch (e) {
          console.error('Cloud saveMaterialGroups error:', e);
        }
        return;
      }

      try {

        const res = await fetch('/api/dossier/material_groups/save', {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({

            customer: selectedCustomer.value,

            department: selectedDepartment.value,

            contract_name: selectedContract.value,

            material_groups: materialGroups.value

          })

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

        }

      } catch (e) {

        console.error('Fout bij synchroniseren materiaalgroepen:', e);

      }

    };

    const addMaterialGroup = async () => {

      const title = prompt('Voer benaming in voor de nieuwe materiaalgroep / categoriekaart:', 'Tools - Opslag - Kleurcodering');

      if (!title || !title.trim()) return;

      const newGrp = {

        id: 'grp_' + Date.now(),

        title: title.trim(),

        items: []

      };

      materialGroups.value.push(newGrp);

      await saveMaterialGroupsToBackend();

      showToast(`Materiaalgroep '${title.trim()}' toegevoegd!`);

    };

    const renameMaterialGroup = async (group) => {

      const newTitle = prompt('Nieuwe benaming voor deze categoriekaart:', group.title);

      if (!newTitle || !newTitle.trim() || newTitle.trim() === group.title) return;

      group.title = newTitle.trim();

      await saveMaterialGroupsToBackend();

      showToast('Benaming categoriekaart bijgewerkt!');

    };

    const deleteMaterialGroup = async (grpIdx) => {

      const grp = materialGroups.value[grpIdx];

      if (!grp) return;

      if (grp.items && grp.items.length > 0) {

        if (!confirm(`Weet u zeker dat u de kaart '${grp.title}' inclusief ${grp.items.length} artikel(en) wilt verwijderen?`)) return;

      }

      materialGroups.value.splice(grpIdx, 1);

      await saveMaterialGroupsToBackend();

      showToast(`Materiaalgroep verwijderd.`);

    };

    // Open material modal specifically for a targeted group

    const openAddMaterialModal = (targetGroupId = null) => {

      activeMaterialGroupId.value = targetGroupId || materialGroups.value[0]?.id || 'grp_default';

      materialMode.value = hasPriceList.value ? 'pricelist' : 'custom';

      materialPricelistSearch.value = '';

      selectedPricelistItem.value = null;

      materialForm.value = {

        article_nr: '',

        description: '',

        category: 'Hardware & Tools',

        unit: 'stuks',

        qty: 1,

        unit_price: 0.0,

        discount_pct: 0.0,

        item_type: 'Eenmalig',

        notes: ''

      };

      showAddMaterialModal.value = true;

    };

    const selectPriceListItemForMaterial = (item) => {

      selectedPricelistItem.value = item;

      materialForm.value.article_nr = item.article_nr || '-';

      materialForm.value.description = item.description || item.product_name;

      materialForm.value.category = (item.category && String(item.category).trim()) || 'Hardware & Tools';

      materialForm.value.unit = item.packaging || 'stuks';

      materialForm.value.unit_price = item.unit_price || 0.0;

      materialForm.value.discount_pct = item.discount_pct || 0.0;

    };

    const submitManualMaterial = async () => {

      if (!materialForm.value.description.trim()) {

        alert('Gelieve een omschrijving op te geven.');

        return;

      }

      const qty = parseFloat(materialForm.value.qty) || 1;

      const unitPrice = parseFloat(materialForm.value.unit_price) || 0.0;

      const discountPct = parseFloat(materialForm.value.discount_pct) || 0.0;

      const netPrice = Math.round(unitPrice * (1.0 - discountPct / 100.0) * 100) / 100;

      const lineTotal = Math.round(netPrice * qty * 100) / 100;

      const newItem = {

        id: 'mat_' + Date.now(),

        article_nr: materialForm.value.article_nr || '-',

        description: materialForm.value.description.trim(),

        category: materialForm.value.category || 'Hardware & Tools',

        unit: materialForm.value.unit || 'stuks',

        qty: qty,

        unit_price: unitPrice,

        discount_pct: discountPct,

        net_price: netPrice,

        line_total: lineTotal,

        item_type: materialForm.value.item_type || 'Eenmalig',

        notes: materialForm.value.notes || ''

      };

      // Find target group

      let targetGrp = materialGroups.value.find(g => g.id === activeMaterialGroupId.value);

      if (!targetGrp && materialGroups.value.length > 0) {

        targetGrp = materialGroups.value[0];

      }

      if (targetGrp) {

        if (!targetGrp.items) targetGrp.items = [];

        targetGrp.items.push(newItem);

      }

      await saveMaterialGroupsToBackend();

      showAddMaterialModal.value = false;

      showToast(`Artikel '${newItem.description}' toegevoegd aan '${targetGrp?.title || 'contract'}'!`);

    };

    const deleteManualMaterial = async (groupId, itemId) => {

      const grp = materialGroups.value.find(g => g.id === groupId);

      if (!grp || !grp.items) return;

      const idx = grp.items.findIndex(it => it.id === itemId);

      if (idx !== -1) {

        grp.items.splice(idx, 1);

        await saveMaterialGroupsToBackend();

        showToast('Artikel verwijderd.');

      }

    };

    // =========================================================================

    // STANDAARD PAKKETTEN (STARTER KITS) & TOOLS CHECKLIST & TOESLAGEN LOGIC

    // =========================================================================

    const standardPackages = ref([]);

    const loadingPackages = ref(false);

    const showApplyPackageModal = ref(false);

    const selectedPackageId = ref('pkg_basic');

    const packageInsertMode = ref('new_card'); // 'new_card' or 'existing_card'

    const packageTargetGroup = ref('');

    const applyingPackage = ref(false);

    // Standaardpakketten aanmaken & artikelbeheer

    const showNewPackageModal = ref(false);

    const newPackageForm = ref({ name: '', description: '' });

    const activePackageIdForNewItem = ref(null);

    const newItemForm = ref({

      mode: 'pricelist',

      selectedArticleNr: '',

      article_nr: '',

      name: '',

      category: 'Hulpmaterialen',

      packaging: 'stuks',

      unit_price: 0,

      qty: 1,

      item_type: 'Eenmalig'

    });

    const editingPackageId = ref(null);

    const editingPackageName = ref('');

    const editingPackageDescription = ref('');

    const startEditingPackage = (pkg) => {

      editingPackageId.value = pkg.id;

      editingPackageName.value = pkg.name || '';

      editingPackageDescription.value = pkg.description || '';

    };

    const cancelEditingPackage = () => {

      editingPackageId.value = null;

      editingPackageName.value = '';

      editingPackageDescription.value = '';

    };

    const savePackageInfo = async (pkgId) => {

      const pkg = standardPackages.value.find(p => p.id === pkgId);

      if (!pkg) return;

      const newName = editingPackageName.value.trim();

      if (!newName) {

        alert("Vul a.u.b. een pakketnaam in");

        return;

      }

      pkg.name = newName;

      pkg.description = editingPackageDescription.value.trim();

      await saveAllStandardPackages();

      editingPackageId.value = null;

      showToast(`Pakketnaam gewijzigd naar '${newName}'!`);

    };

    const createStandardPackage = async () => {

      const name = newPackageForm.value.name.trim();

      if (!name) {

        alert("Vul a.u.b. een pakketnaam in");

        return;

      }

      const newPkg = {

        id: `pkg_${Date.now()}`,

        name: name,

        description: newPackageForm.value.description.trim(),

        items: []

      };

      standardPackages.value.push(newPkg);

      await saveAllStandardPackages();

      newPackageForm.value = { name: '', description: '' };

      showNewPackageModal.value = false;

      showToast(`Pakket '${newPkg.name}' succesvol aangemaakt!`);

    };

    const deleteStandardPackage = async (pkgId) => {

      const pkg = standardPackages.value.find(p => p.id === pkgId);

      const pkgName = pkg ? pkg.name : pkgId;

      if (!confirm(`Weet u zeker dat u het pakket '${pkgName}' wilt verwijderen?`)) return;

      standardPackages.value = standardPackages.value.filter(p => p.id !== pkgId);

      await saveAllStandardPackages();

      showToast(`Pakket '${pkgName}' verwijderd!`);

    };

    const onPricelistArticleSelect = () => {

      const artNr = newItemForm.value.selectedArticleNr;

      const allItems = priceListItems.value || [];

      const it = allItems.find(item => String(item.article_nr) === String(artNr));

      if (it) {

        newItemForm.value.article_nr = it.article_nr || '-';

        newItemForm.value.name = it.description || it.product_name || it.name || '';

        newItemForm.value.category = it.category || 'Hulpmaterialen';

        newItemForm.value.packaging = it.packaging || 'stuks';

        newItemForm.value.unit_price = Number(it.unit_price !== undefined ? it.unit_price : (it.price !== undefined ? it.price : it.net_price)) || 0;

      }

    };

    const addItemToPackage = async (pkgId) => {

      const pkg = standardPackages.value.find(p => p.id === pkgId);

      if (!pkg) return;

      const artName = newItemForm.value.name.trim();

      if (!artName) {

        alert("Vul a.u.b. een artikelnaam in");

        return;

      }

      if (!pkg.items) pkg.items = [];

      pkg.items.push({

        article_nr: newItemForm.value.article_nr || '-',

        name: artName,

        category: newItemForm.value.category || 'Hulpmaterialen',

        packaging: newItemForm.value.packaging || 'stuks',

        unit_price: Number(newItemForm.value.unit_price) || 0,

        qty: Number(newItemForm.value.qty) || 1,

        item_type: newItemForm.value.item_type || 'Eenmalig',

        is_custom: newItemForm.value.mode === 'manual'

      });

      await saveAllStandardPackages();

      activePackageIdForNewItem.value = null;

      newItemForm.value = {

        mode: 'pricelist',

        selectedArticleNr: '',

        article_nr: '',

        name: '',

        category: 'Hulpmaterialen',

        packaging: 'stuks',

        unit_price: 0,

        qty: 1,

        item_type: 'Eenmalig'

      };

      showToast(`Artikel toegevoegd aan pakket '${pkg.name}'!`);

    };

    const removeItemFromPackage = async (pkgId, itemIdx) => {

      const pkg = standardPackages.value.find(p => p.id === pkgId);

      if (!pkg || !pkg.items) return;

      pkg.items.splice(itemIdx, 1);

      await saveAllStandardPackages();

      showToast("Artikel verwijderd uit pakket!");

    };

    const saveAllStandardPackages = async () => {

      if (isCloudMode) {
        try {
          await CloudDB.setDoc('settings', 'standard_packages', {
            name: 'standard_packages',
            data_json: JSON.stringify(standardPackages.value),
            updated_at: new Date().toISOString()
          });
        } catch (e) {
          console.error('Cloud saveAllStandardPackages error:', e);
        }
        return;
      }

      try {

        const res = await fetch('/api/settings/standard-packages', {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({ packages: standardPackages.value })

        });

        const data = await res.json();

        if (res.ok && data.status === 'success') {

          standardPackages.value = data.packages;

        }

      } catch (e) {

        console.error('Fout bij opslaan van standaardpakketten:', e);

      }

    };

    const fetchStandardPackages = async () => {
      if (isCloudMode) {
        try {
          loadingPackages.value = true;
          const doc = await CloudDB.getDoc('settings', 'standard_packages');
          if (doc && doc.data_json) {
            standardPackages.value = JSON.parse(doc.data_json);
          }
          return;
        } catch (err) {
          console.error("Cloud standard packages error:", err);
          return;
        } finally {
          loadingPackages.value = false;
        }
      }
      try {
        loadingPackages.value = true;
        const res = await fetch('/api/settings/standard-packages');
        const data = await res.json();
        if (res.ok) {
          standardPackages.value = data.packages || [];
        }
      } catch (e) {
        console.error('Fout bij ophalen standaardpakketten:', e);
      } finally {
        loadingPackages.value = false;
      }
    };

    const openApplyPackageModal = async () => {

      await fetchStandardPackages();

      if (standardPackages.value.length > 0) {

        selectedPackageId.value = standardPackages.value[0].id;

      }

      packageInsertMode.value = 'new_card';

      packageTargetGroup.value = materialGroups.value[0]?.name || 'Hardware, Tools & Extra Materialen';

      showApplyPackageModal.value = true;

    };

    const submitApplyPackage = async () => {

      if (!dossier.value || !selectedPackageId.value) return;

      if (isCloudMode) {
        try {
          applyingPackage.value = true;
          const pkg = standardPackages.value.find(p => p.id === selectedPackageId.value);
          if (!pkg) { alert('Pakket niet gevonden'); return; }
          const newItems = (pkg.items || []).map((it, idx) => ({
            id: `pkg_${Date.now()}_${idx}`,
            category: it.category || 'Hardware & Tools',
            article_nr: it.article_nr || '-',
            description: it.name || it.description || 'Artikel',
            item_type: 'Eenmalig',
            qty: parseFloat(it.qty) || 1,
            unit: it.unit || 'Stuks',
            unit_price: parseFloat(it.unit_price) || 0,
            discount_pct: 0.0,
            net_price: parseFloat(it.unit_price) || 0
          }));
          if (!Array.isArray(materialGroups.value) || materialGroups.value.length === 0) {
            materialGroups.value = [{ id: 'grp_' + Date.now(), title: 'Hardware, Tools & Extra Materialen', items: [] }];
          }
          if (packageInsertMode.value === 'new_card') {
            materialGroups.value.push({ id: 'grp_' + Date.now(), title: pkg.name, items: newItems });
          } else {
            const grp = materialGroups.value.find(g => (g.title || g.name) === packageTargetGroup.value) || materialGroups.value[0];
            grp.items = [...(grp.items || []), ...newItems];
          }
          await saveMaterialGroupsToBackend();
          showApplyPackageModal.value = false;
          showToast(`Starterspakket '${pkg.name}' toegevoegd aan contract!`);
        } catch (e) {
          console.error('Cloud submitApplyPackage error:', e);
          alert('Fout bij toepassen pakket: ' + (e.message || e));
        } finally {
          applyingPackage.value = false;
        }
        return;
      }

      try {

        applyingPackage.value = true;

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/package/apply`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({

            package_id: selectedPackageId.value,

            as_new_card: packageInsertMode.value === 'new_card',

            target_group_name: packageTargetGroup.value

          })

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

          if (data.dossier?.fase2?.material_groups) {

            materialGroups.value = data.dossier.fase2.material_groups;

          }

          showApplyPackageModal.value = false;

          showToast(data.message || 'Standaard pakket succesvol toegevoegd aan contract!');

        } else {

          alert(data.error || 'Fout bij toepassen pakket');

        }

      } catch (e) {

        alert('Netwerkfout bij toepassen pakket');

      } finally {

        applyingPackage.value = false;

      }

    };

    // Tools Checklist uit Audit

    const detectedTools = computed(() => {

      return dossier.value?.ilac_calculation?.summary?.detected_tools || [];

    });

    const addingTool = ref({});

    const toolTargetCardMap = ref({});

    const addToolToContractCard = async (toolItem, targetCardName = null) => {

      if (!dossier.value) return;

      const targetCard = targetCardName || toolTargetCardMap.value[toolItem.tool_name] || materialGroups.value[0]?.name || 'Hardware, Tools & Extra Materialen';

      const artNr = toolItem.selected_article_nr || toolItem.suggested_items?.[0]?.article_nr || '';

      if (isCloudMode) {
        try {
          addingTool.value[toolItem.tool_name] = true;
          const sug = (toolItem.suggested_items || []).find(s => s.article_nr === artNr) || toolItem.suggested_items?.[0] || {};
          if (!Array.isArray(materialGroups.value) || materialGroups.value.length === 0) {
            materialGroups.value = [{ id: 'grp_' + Date.now(), title: targetCard, items: [] }];
          }
          let grp = materialGroups.value.find(g => (g.title || g.name) === targetCard);
          if (!grp) {
            grp = { id: 'grp_' + Date.now(), title: targetCard, items: [] };
            materialGroups.value.push(grp);
          }
          grp.items = grp.items || [];
          grp.items.push({
            id: 'tool_' + Date.now(),
            category: sug.category || 'Hardware & Tools',
            article_nr: sug.article_nr || artNr || '-',
            description: sug.description || toolItem.tool_name,
            item_type: 'Eenmalig',
            qty: toolItem.recommended_qty || 1,
            unit: sug.packaging || 'Stuks',
            unit_price: parseFloat(sug.unit_price) || 0,
            discount_pct: 0.0,
            net_price: parseFloat(sug.unit_price) || 0
          });
          await saveMaterialGroupsToBackend();
          toolItem.status = 'added';
          showToast(`Artikel voor '${toolItem.tool_name}' toegevoegd aan '${targetCard}'!`);
        } catch (e) {
          console.error('Cloud addTool error:', e);
          alert('Fout bij toevoegen tool: ' + (e.message || e));
        } finally {
          addingTool.value[toolItem.tool_name] = false;
        }
        return;
      }

      try {

        addingTool.value[toolItem.tool_name] = true;

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/tools/add_to_card`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({

            tool_name: toolItem.tool_name,

            article_nr: artNr,

            target_group_name: targetCard,

            qty: toolItem.recommended_qty || 1

          })

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

          if (data.dossier?.fase2?.material_groups) {

            materialGroups.value = data.dossier.fase2.material_groups;

          }

          toolItem.status = 'added';

          showToast(`Artikel voor '${toolItem.tool_name}' toegevoegd aan '${targetCard}'!`);

        } else {

          alert(data.error || 'Fout bij toevoegen artikel voor tool');

        }

      } catch (e) {

        alert('Netwerkfout bij toevoegen tool');

      } finally {

        addingTool.value[toolItem.tool_name] = false;

      }

    };

    // Indexation & Surcharge Management

    const availableIndexCategories = [

      'Olien ',

      'Food Olien',

      'Vetten',

      'Food Vetten',

      'Reinigers',

      'Hardware & Tools',

      'Hulpmaterialen',

      'Automatic lubrication',

      'STO Partner Uitvoering',

      'PM & Regie'

    ];

    const indexationForm = ref({

      active: false,

      percentage: 3.5,

      type: 'general',

      categories: ['Olien ', 'Food Olien', 'Vetten', 'Food Vetten', 'Reinigers'],

      effective_date: new Date().toISOString().split('T')[0],

      note: ''

    });

    const toggleIndexCategory = (cat) => {

      if (!Array.isArray(indexationForm.value.categories)) {

        indexationForm.value.categories = [];

      }

      const idx = indexationForm.value.categories.indexOf(cat);

      if (idx >= 0) {

        indexationForm.value.categories.splice(idx, 1);

      } else {

        indexationForm.value.categories.push(cat);

      }

    };

    const selectAllIndexCategories = () => {

      indexationForm.value.categories = [...availableIndexCategories];

    };

    const selectProductsIndexCategories = () => {

      indexationForm.value.categories = ['Olien ', 'Food Olien', 'Vetten', 'Food Vetten', 'Reinigers'];

    };

    const selectLaborIndexCategories = () => {

      indexationForm.value.categories = ['STO Partner Uitvoering'];

    };

    const toggleSuiteIndexCategory = (cat) => {

      if (!suiteSettings.value.indexation) return;

      if (!Array.isArray(suiteSettings.value.indexation.categories)) {

        suiteSettings.value.indexation.categories = [];

      }

      const idx = suiteSettings.value.indexation.categories.indexOf(cat);

      if (idx >= 0) {

        suiteSettings.value.indexation.categories.splice(idx, 1);

      } else {

        suiteSettings.value.indexation.categories.push(cat);

      }

    };

    const selectAllSuiteIndexCategories = () => {

      if (!suiteSettings.value.indexation) return;

      suiteSettings.value.indexation.categories = [...availableIndexCategories];

    };

    const selectProductsSuiteIndexCategories = () => {

      if (!suiteSettings.value.indexation) return;

      suiteSettings.value.indexation.categories = ['Olien ', 'Food Olien', 'Vetten', 'Food Vetten', 'Reinigers'];

    };

    const toggleSuiteSurchargeCategory = (cat) => {

      if (!suiteSettings.value.temporary_surcharge) {

        suiteSettings.value.temporary_surcharge = {

          active: false,

          percentage: 5.0,

          name: 'Grondstoffentoeslag Olie (Straat van Hormuz)',

          categories: []

        };

      }

      if (!Array.isArray(suiteSettings.value.temporary_surcharge.categories)) {

        suiteSettings.value.temporary_surcharge.categories = [];

      }

      const idx = suiteSettings.value.temporary_surcharge.categories.indexOf(cat);

      if (idx >= 0) {

        suiteSettings.value.temporary_surcharge.categories.splice(idx, 1);

      } else {

        suiteSettings.value.temporary_surcharge.categories.push(cat);

      }

    };

    const selectOilGreaseSuiteSurchargeCategories = () => {

      if (!suiteSettings.value.temporary_surcharge) return;

      suiteSettings.value.temporary_surcharge.categories = ['Olien ', 'Food Olien', 'Vetten', 'Food Vetten'];

    };

    const selectAllSuiteSurchargeCategories = () => {

      if (!suiteSettings.value.temporary_surcharge) return;

      suiteSettings.value.temporary_surcharge.categories = [...availableIndexCategories];

    };

    const clearSuiteSurchargeCategories = () => {

      if (!suiteSettings.value.temporary_surcharge) return;

      suiteSettings.value.temporary_surcharge.categories = [];

    };

    const surchargeForm = ref({

      active: false,

      percentage: 5.0,

      name: 'Grondstoffentoeslag Olie (Straat van Hormuz)',

      categories: ['Olien ', 'Food Olien', 'Vetten', 'Food Vetten']

    });

    const initContractSettingsForms = () => {

      if (!dossier.value) return;

      const idx = dossier.value.indexation || {};

      indexationForm.value = {

        active: !!idx.active,

        percentage: idx.percentage !== undefined ? idx.percentage : 3.5,

        type: idx.type || 'general',

        categories: Array.isArray(idx.categories) && idx.categories.length > 0

          ? [...idx.categories]

          : ['Olien ', 'Food Olien', 'Vetten', 'Food Vetten', 'Reinigers'],

        effective_date: new Date().toISOString().split('T')[0],

        note: ''

      };

      const sur = dossier.value.temporary_surcharge || {};

      surchargeForm.value = {

        active: !!sur.active,

        percentage: sur.percentage !== undefined ? sur.percentage : 5.0,

        name: sur.name || 'Grondstoffentoeslag Olie (Straat van Hormuz)',

        categories: sur.categories || ['Olien ', 'Food Olien', 'Vetten', 'Food Vetten']

      };

    };

    const previewCompoundedFee = computed(() => {

      const cur = Number(proposalSummary.value.base_monthly_fee || proposalSummary.value.monthly_fee || 0);

      const pct = Number(indexationForm.value.percentage) || 0;

      if (!indexationForm.value.active || pct === 0) return cur;

      return Math.round(cur * (1.0 + pct / 100.0) * 100) / 100;

    });

    const submitIndexationUpdate = async () => {

      if (!dossier.value) return;

      if (isCloudMode) {
        try {
          const idx = dossier.value.indexation = dossier.value.indexation || { active: false, percentage: 0.0, type: 'general', log: [] };
          idx.active = Boolean(indexationForm.value.active);
          idx.percentage = Number(indexationForm.value.percentage) || 0.0;
          idx.type = indexationForm.value.type || 'general';
          if (idx.active && idx.percentage !== 0) {
            idx.log = idx.log || [];
            idx.log.unshift({
              id: 'idx_' + Date.now(),
              timestamp: new Date().toLocaleString('nl-NL'),
              effective_date: indexationForm.value.effective_date || new Date().toISOString().slice(0, 10),
              percentage: idx.percentage,
              type: idx.type,
              categories: indexationForm.value.categories || [],
              note: indexationForm.value.note || 'Indexatie',
              active: true
            });
          }
          await recalculateAndSaveCloudDossier(false);
          initContractSettingsForms();
          showToast('Indexatie succesvol doorgerekend op laatste fee en gelogd!');
        } catch (e) {
          alert('Fout bij opslaan indexatie: ' + (e.message || e));
        }
        return;
      }

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/indexation`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify(indexationForm.value)

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

          initContractSettingsForms();

          showToast('Indexatie succesvol doorgerekend op laatste fee en gelogd!');

        } else {

          alert(data.error || 'Fout bij opslaan indexatie');

        }

      } catch (e) {

        alert('Netwerkfout bij opslaan indexatie');

      }

    };

    const deleteIndexationEntry = async (entryId) => {

      if (!confirm("Weet u zeker dat u deze indexatiemutatie wilt verwijderen? De fee wordt automatisch herberekend uit de overgebleven mutaties.")) return;

      if (isCloudMode) {
        if (dossier.value?.indexation?.log) {
          dossier.value.indexation.log = dossier.value.indexation.log.filter(e => e.id !== entryId);
          await recalculateAndSaveCloudDossier(false);
          initContractSettingsForms();
          showToast('Indexering verwijderd en fee succesvol herberekend!');
        }
        return;
      }

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/indexation/delete`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({ entry_id: entryId })

        });

        const data = await res.json();

        if (res.ok && data.status === 'success') {

          dossier.value = data.dossier;

          initContractSettingsForms();

          showToast('Indexering verwijderd en fee succesvol herberekend!');

        } else {

          alert(data.error || 'Kon indexatiemutatie niet verwijderen');

        }

      } catch (e) {

        console.error(e);

        alert('Netwerkfout bij verwijderen indexatiemutatie');

      }

    };

    const submitSurchargeUpdate = async () => {

      if (!dossier.value) return;

      if (isCloudMode) {
        dossier.value.temporary_surcharge = { ...surchargeForm.value };
        await recalculateAndSaveCloudDossier(false);
        showToast('Tijdelijke grondstoffentoeslag bijgewerkt!');
        return;
      }

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/surcharge`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify(surchargeForm.value)

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

          showToast('Tijdelijke grondstoffentoeslag bijgewerkt!');

        } else {

          alert(data.error || 'Fout bij opslaan toeslag');

        }

      } catch (e) {

        alert('Netwerkfout bij opslaan toeslag');

      }

    };

    // Helper for tool badges

    const getToolBadgeColor = (tool) => {

      if (!tool) return 'bg-slate-100 text-slate-700 border-slate-200';

      const t = tool.toLowerCase();

      if (t.includes('accugreaser') || t.includes('vetpistool')) return 'bg-sky-50 text-sky-700 border-sky-200';

      if (t.includes('vulpomp') || t.includes('cls')) return 'bg-amber-50 text-amber-700 border-amber-200';

      if (t.includes('spuitbus') || t.includes('spray')) return 'bg-purple-50 text-purple-700 border-purple-200';

      if (t.includes('single point') || t.includes('service pack') || t.includes('spl')) return 'bg-emerald-50 text-emerald-700 border-emerald-200';

      if (t.includes('oliekan')) return 'bg-indigo-50 text-indigo-700 border-indigo-200';

      if (t.includes('staalname')) return 'bg-teal-50 text-teal-700 border-teal-200';

      return 'bg-slate-100 text-slate-700 border-slate-200';

    };

    // =========================================================================

    // VERSIEBEHEER (FASE 2 AFRONDEN & FASE 3 SELECTIE)

    // =========================================================================

    const openSaveVersionModal = () => {

      const versions = dossier.value?.versions || [];

      const nextTag = `v1.${versions.length}`;

      versionForm.value = {

        tag: nextTag,

        note: ''

      };

      showVersionModal.value = true;

    };

    const submitSaveVersion = async () => {

      if (!dossier.value) return;

      savingVersion.value = true;

      if (isCloudMode) {
        try {
          if (!Array.isArray(dossier.value.versions)) dossier.value.versions = [];
          let vTag = (versionForm.value.tag || '').trim();
          if (!vTag) {
            const cnt = dossier.value.versions.length;
            vTag = cnt > 0 ? `v1.${cnt}` : 'v1.0';
          }
          const nowIso = new Date().toISOString().slice(0, 16).replace('T', ' ');
          const snapshot = {
            version_tag: vTag,
            created_at: nowIso,
            note: (versionForm.value.note || '').trim(),
            settings: JSON.parse(JSON.stringify(dossier.value.settings || {})),
            summary: JSON.parse(JSON.stringify(dossier.value.ilac_calculation?.summary || {})),
            fase2_work_hours: JSON.parse(JSON.stringify(dossier.value.fase2?.work_hours || {})),
            fase2_proposal_summary: JSON.parse(JSON.stringify(dossier.value.fase2?.proposal_summary || {})),
            material_groups: JSON.parse(JSON.stringify(dossier.value.fase2?.material_groups || [])),
            doorsmeren: JSON.parse(JSON.stringify(dossier.value.fase2?.doorsmeren || [])),
            proposal: JSON.parse(JSON.stringify(dossier.value.proposal || {}))
          };
          const exIdx = dossier.value.versions.findIndex(v => v.version_tag === vTag);
          if (exIdx >= 0) dossier.value.versions[exIdx] = snapshot;
          else dossier.value.versions.push(snapshot);
          dossier.value.active_version_id = vTag;
          dossier.value.prices_frozen = true;

          await CloudDB.saveDossierFull(selectedCustomer.value, selectedDepartment.value, selectedContract.value, dossier.value, false);
          showToast(`Versie ${vTag} succesvol vastgelegd!`);
          showVersionModal.value = false;
          activePhase.value = 'phase3';
        } catch (e) {
          console.error('Cloud save version error:', e);
          alert('Fout bij opslaan versie: ' + (e.message || e));
        } finally {
          savingVersion.value = false;
        }
        return;
      }

      try {

        const res = await fetch('/api/dossier/version/save', {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({

            customer: selectedCustomer.value,

            department: selectedDepartment.value,

            contract_name: selectedContract.value,

            note: versionForm.value.note.trim(),

            version_tag: versionForm.value.tag.trim()

          })

        });

        const data = await res.json();

        if (res.ok) {

          if (dossier.value) {

            dossier.value.versions = data.versions;

            dossier.value.active_version_id = data.active_version_id;

          }

          showToast(`Versie ${data.version_tag} succesvol vastgelegd!`);

          showVersionModal.value = false;

          activePhase.value = 'phase3';

        } else {

          alert(data.error || 'Fout bij opslaan versie');

        }

      } catch (e) {

        alert('Netwerkfout bij opslaan versie');

      } finally {

        savingVersion.value = false;

      }

    };

    const restoreVersionToActive = async (versionTag) => {

      if (!confirm(`Weet u zeker dat u versie '${versionTag}' wilt herstellen als actieve werkversie? Huidige niet-opgeslagen wijzigingen in Fase 2 worden overschreven.`)) return;

      if (isCloudMode) {
        try {
          const target = (dossier.value?.versions || []).find(v => v.version_tag === versionTag);
          if (!target) { alert(`Versie ${versionTag} niet gevonden`); return; }
          if (target.settings) dossier.value.settings = JSON.parse(JSON.stringify(target.settings));
          dossier.value.fase2 = dossier.value.fase2 || {};
          if (target.fase2_work_hours) dossier.value.fase2.work_hours = JSON.parse(JSON.stringify(target.fase2_work_hours));
          if (target.fase2_proposal_summary) dossier.value.fase2.proposal_summary = JSON.parse(JSON.stringify(target.fase2_proposal_summary));
          if (target.doorsmeren) dossier.value.fase2.doorsmeren = JSON.parse(JSON.stringify(target.doorsmeren));
          if (target.material_groups) {
            dossier.value.fase2.material_groups = JSON.parse(JSON.stringify(target.material_groups));
            const allM = [];
            target.material_groups.forEach(g => allM.push(...(g.items || [])));
            dossier.value.fase2.manual_items = allM;
            if (dossier.value.ilac_calculation) dossier.value.ilac_calculation.manual_items = allM;
          }
          if (target.proposal) dossier.value.proposal = JSON.parse(JSON.stringify(target.proposal));
          dossier.value.active_version_id = versionTag;
          await recalculateAndSaveCloudDossier(false);
          selectedProposalVersion.value = 'current';
          showToast(`Versie ${versionTag} succesvol hersteld!`);
        } catch (e) {
          console.error('Cloud restore version error:', e);
          alert('Fout bij herstellen versie: ' + (e.message || e));
        }
        return;
      }

      try {

        const res = await fetch('/api/dossier/version/restore', {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({

            customer: selectedCustomer.value,

            department: selectedDepartment.value,

            contract_name: selectedContract.value,

            version_tag: versionTag

          })

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

          selectedProposalVersion.value = 'current';

          showToast(`Versie ${versionTag} succesvol hersteld!`);

        } else {

          alert(data.error || 'Fout bij herstellen versie');

        }

      } catch (e) {

        alert('Netwerkfout bij herstellen versie');

      }

    };

    // =========================================================================

    // FASE 3: VOORSTEL & WAARDEPROPOSITIE (RAPPORTAGE P. 20 - 30)

    // =========================================================================

    const DEFAULT_PROPOSAL_TEXTS = {
      inleiding: 'Gedegen smeertechnisch onderhoud (STO) staat aan de basis van een betrouwbare industrie/productielocatie. Tot 40% van een onderhoudsbudget gaat op aan activiteiten die smeergerelateerd zijn. Denk hierbij aan schades, maar ook het vroegtijdig gepland vervangen van machineonderdelen. Doelstellingen:<ol><li>Verbeteren en stabiliseren van de technische beschikbaarheid</li><li>Reduceren smeergerelateerde schades (kosten uren - spares)</li><li>Optimaliseren van smeertechnisch onderhoud (kosten uren - lubricants)</li></ol>',
      huidige_situatie: 'Het smeertechnisch onderhoud wordt reeds langere tijd uitgevoerd, maar er is behoefte aan verhoogde controle, transparantie en een geoptimaliseerd smeerplan. Interflon stelt een geborgde aanpak voor met MicPol®-technologie en onderbrenging in ILAC Pro.',
      scope_toelichting: 'De totale scope bij <strong>[Klantnaam]</strong> van afdeling <strong>[Afdeling]</strong> voor dit optimalisatieproject bevat <strong>[AantalPunten] unieke (smeer)punten/acties</strong>. (Zie Fig. 1) Alle analyses en berekeningen in dit document zijn gebaseerd op onderstaande scope.',
      projectaanpak: 'Om ervoor te zorgen dat de gedefinieerde doelstellingen worden bereikt, stelt Interflon een gestructureerde aanpak voor:<ol><li><strong>Documenteren &amp; beheren</strong> van smeerpunten, benodigde smeermiddelen en smeerfrequentie in de Interflon Lubrication management software ILAC Pro;</li><li><strong>Uitvoer van smeerwerkzaamheden</strong> door een Interflon gecertificeerde partner;</li><li><strong>Levering van gecertificeerde smeermiddelen</strong> met unieke MicPol®-technologie voor de beste wrijvingsvermindering op basis van een vast bedrag per maand;</li><li><strong>Kwaliteits- en optimalisatie-inspectie</strong> op smeertechnisch onderhoud door een Interflon Lubrication Consultant.</li></ol>',
      waardepropositie: 'De detailopname van het smeeronderhoud toont een aanzienlijk besparingspotentieel aan, gerealiseerd door de inzet van Interflon MicPol®-technologie in combinatie met een geoptimaliseerde onderhoudsaanpak. Ten opzichte van het aangeboden voorstel bedraagt de directe besparing circa 32% per jaar.',
      smeeronderhoud_beheer: 'Op verzoek van <strong>[Klantnaam]</strong> is dit voorstel gebaseerd op het in beheer en verantwoordelijkheid uitbesteden aan Interflon. Interflon levert de uren voor smeertechnisch onderhoud via een gecertificeerde partner. Interflon voert met eigen mensen planning- en inspectiecontroles uit (project management 15%).',
      tarieven_partner_toelichting: 'Interflon werkt met regionaal gecertificeerde partners voor de uitvoer van smeertechnisch onderhoud. In fig. 4 vindt u een overzicht van de tarieven van de gecertificeerde partner en het administratieve opslagpercentage (<strong>[OpslagPct]%</strong>) dat Interflon hierin op regie zal verrekenen.',
      tarieven_interflon_toelichting: 'De tarieven voor alle overige door Interflon aangeboden services ziet u in fig. 5:',
      project_uitgangspunten: '<ul><li>Uitvoering van smeertechnisch onderhoud voor de duur van <strong>[ContractduurMaanden] maanden ([Contractduur])</strong>.</li><li>Uitvoeringskosten zijn gebaseerd op praktische tijdsduur en businesscase calculaties en worden 3-maandelijks geëvalueerd.</li><li>Werkzaamheden worden uitgevoerd op werkdagen tussen 07:00 en 17:00 uur (minimaal 8 uur per dag inclusief reistijd).</li><li>Bij uitbreiding van de scope met nieuwe afdelingen worden deze op dezelfde ILAC-licentie toegevoegd zonder extra softwarekosten.</li></ul>',
      leveringsvoorwaarden: '1. Deze offerte is 30 dagen geldig na uitgifte.<br>2. Alle vermelde prijzen zijn in euro\'s en exclusief BTW.<br>3. Prijzen zijn inclusief reistijd en -kosten, maar exclusief verblijfskosten, met uitzondering van de arbeidstarieven voor uitvoer STO.<br>4. Prijsindexering arbeid conform tarievenlijst servicepartner éénmaal per kalenderjaar op basis van de Agoria formule in relatie tot PC 111.02.<br>5. Prijsindexering Interflon-services en -producten vindt éénmaal per kalenderjaar plaats.<br>6. Betaling: op fixed basis, met uitzondering van de uitvoering van het smeeronderhoud welke op regiebasis wordt doorbelast.'
    };

    const PROPOSAL_SECTION_DEFS = [
      { key: 'inleiding', title: 'Inleiding & Doelstellingen', page: 'Blad 2', isContractSpecific: false, isLegal: false },
      { key: 'huidige_situatie', title: 'Huidige Situatie & Behoefte', page: 'Blad 2', isContractSpecific: true, isLegal: false },
      { key: 'scope_toelichting', title: 'Scope Toelichting (boven Fig. 1)', page: 'Blad 2', isContractSpecific: false, isLegal: false },
      { key: 'projectaanpak', title: 'Projectaanpak (4 pijlers)', page: 'Blad 3', isContractSpecific: false, isLegal: false },
      { key: 'waardepropositie', title: 'Waardepropositie Toelichting', page: 'Blad 3', isContractSpecific: true, isLegal: false },
      { key: 'smeeronderhoud_beheer', title: 'Smeeronderhoud in Beheer (boven werkdagen)', page: 'Blad 4', isContractSpecific: false, isLegal: false },
      { key: 'tarieven_partner_toelichting', title: 'Servicetarieven Partner Toelichting (boven Fig. 4)', page: 'Blad 5', isContractSpecific: false, isLegal: false },
      { key: 'tarieven_interflon_toelichting', title: 'Interflon Tarieven Toelichting (boven Fig. 5)', page: 'Blad 5', isContractSpecific: false, isLegal: false },
      { key: 'project_uitgangspunten', title: 'Projectuitgangspunten', page: 'Blad 6', isContractSpecific: false, isLegal: false },
      { key: 'leveringsvoorwaarden', title: 'Leveringsvoorwaarden & Juridische Clausules', page: 'Blad 6', isContractSpecific: false, isLegal: true }
    ];

    const getMergedDefaultProposalTexts = () => {
      const globalTpl = suiteSettings.value?.proposal_template || {};
      const merged = {};
      PROPOSAL_SECTION_DEFS.forEach(s => {
        merged[s.key] = (globalTpl[s.key] !== undefined && globalTpl[s.key] !== '') ? globalTpl[s.key] : DEFAULT_PROPOSAL_TEXTS[s.key];
      });
      return merged;
    };

    const proposalData = computed(() => {

      if (activeVersionSnapshot.value && activeVersionSnapshot.value.proposal) {

        const snapProp = activeVersionSnapshot.value.proposal;
        snapProp.custom_texts = { ...getMergedDefaultProposalTexts(), ...(snapProp.custom_texts || {}) };
        return snapProp;

      }

      if (!dossier.value) return {};

      if (!dossier.value.proposal) {

        dossier.value.proposal = {

          client_ref: 'Management & Engineering',

          doc_id: 'BE/003500-01',

          authors: 'Kenny De Meester, Dennis Broods',

          approved_by: 'Sven Permentier, Wim Peckstadt',

          status: 'Final',

          version_date: new Date().toLocaleDateString('nl-BE', { day: 'numeric', month: 'long', year: 'numeric' }),

          total_pages: '6 (incl. titelpagina + bijlages)',

          custom_texts: getMergedDefaultProposalTexts(),

          client_address: 'Industrieweg 1, 2000 Antwerpen',

          company_number: 'BE 0000.000.000',

          invoice_email: 'facturatie@klant.com',

          maatpak_toggles: {

            execution_work: true,

            project_management: true,

            ilac_license: true,

            oil_analysis: true

          }

        };

      } else {
        dossier.value.proposal.custom_texts = dossier.value.proposal.custom_texts || {};
        const defaults = getMergedDefaultProposalTexts();
        Object.keys(defaults).forEach(k => {
          if (dossier.value.proposal.custom_texts[k] === undefined || dossier.value.proposal.custom_texts[k] === null || dossier.value.proposal.custom_texts[k] === '') {
            dossier.value.proposal.custom_texts[k] = defaults[k];
          }
        });
      }

      return dossier.value.proposal;

    });

    const maatpakToggles = computed({

      get: () => {

        if (!dossier.value?.proposal) return {};

        if (!dossier.value.proposal.maatpak_toggles) {

          dossier.value.proposal.maatpak_toggles = {

            execution_work: true,

            project_management: true,

            ilac_license: true,

            oil_analysis: true

          };

        }

        return dossier.value.proposal.maatpak_toggles;

      },

      set: (v) => {

        if (dossier.value?.proposal) dossier.value.proposal.maatpak_toggles = v;

      }

    });

    const isGroupToggled = (groupId) => {

      if (maatpakToggles.value[groupId] === undefined) {

        maatpakToggles.value[groupId] = true;

      }

      return !!maatpakToggles.value[groupId];

    };

    const toggleMaatpakModule = (key) => {

      maatpakToggles.value[key] = !maatpakToggles.value[key];

    };

    const maatpakTweeluik = computed(() => {

      const summary = proposalSummary.value;

      const wh = (activeVersionSnapshot.value?.fase2_work_hours) || (dossier.value?.fase2?.work_hours) || {};

      const years = (activeVersionSnapshot.value?.settings?.duration_years) || calcYears.value || 3;

      const totalMonths = years * 12;

      const surchActive = Boolean(summary.surcharge_active);

      const surchTotal = surchActive ? (parseFloat(summary.surcharge_total) || 0) : 0;

      const surchMonthly = surchActive ? (parseFloat(summary.surcharge_monthly) || 0) : 0;

      const allInMonthly = summary.total_monthly_fee || summary.monthly_fee || 0;

      const allInBaseMonthly = summary.base_monthly_fee || (surchActive ? Math.max(0, allInMonthly - surchMonthly) : allInMonthly);

      const allInGrandTotal = summary.grand_contract_total || 0;

      let chosenGrandTotal = 0;

      chosenGrandTotal += (summary.products_total || 0);

      chosenGrandTotal += (summary.doorsmeren_total || 0);

      (proposalMaterialGroups.value || []).forEach(grp => {

        if (isGroupToggled(grp.id)) {

          (grp.items || []).forEach(it => {

            const qty = parseFloat(it.qty) || 1;

            const net = parseFloat(it.net_price) || 0;

            const isAnnual = it.item_type === 'Jaarlijks';

            chosenGrandTotal += (qty * net * (isAnnual ? years : 1));

          });

        }

      });

      if (maatpakToggles.value.execution_work) {

        chosenGrandTotal += (summary.total_execution_cost || 0);

      }

      if (maatpakToggles.value.project_management) {

        chosenGrandTotal += (summary.management_cost || 0);

      }

      if (maatpakToggles.value.ilac_license) {

        const licAnnual = parseFloat(wh.software_license_annual) || 1950.0;

        chosenGrandTotal += (licAnnual * years);

      }

      if (maatpakToggles.value.oil_analysis) {

        const analysesYr = parseFloat(wh.oil_analyses_per_year) || 0;

        const unitPrice = parseFloat(wh.analysis_unit_price) || 220.0;

        chosenGrandTotal += (analysesYr * unitPrice * years);

      }

      chosenGrandTotal += parseFloat(wh.training_budget || 0);

      // Tijdelijke toeslag toevoegen aan gekozen scenario (toeslag op smeermiddelen)

      chosenGrandTotal += surchTotal;

      const chosenMonthly = totalMonths > 0 ? (chosenGrandTotal / totalMonths) : 0;

      const chosenBaseMonthly = Math.max(0, chosenMonthly - surchMonthly);

      const clientBaselineAnnual = Math.round((chosenMonthly * 12) * 1.462);

      const interflonAnnual = Math.round(chosenMonthly * 12);

      const savingEuro = clientBaselineAnnual - interflonAnnual;

      const savingPct = clientBaselineAnnual > 0 ? Math.round((savingEuro / clientBaselineAnnual) * 100) : 32;

      return {

        allInMonthly: Math.round(allInMonthly * 100) / 100,

        allInBaseMonthly: Math.round(allInBaseMonthly * 100) / 100,

        allInGrandTotal: Math.round(allInGrandTotal * 100) / 100,

        chosenMonthly: Math.round(chosenMonthly * 100) / 100,

        chosenBaseMonthly: Math.round(chosenBaseMonthly * 100) / 100,

        chosenGrandTotal: Math.round(chosenGrandTotal * 100) / 100,

        surchMonthly: Math.round(surchMonthly * 100) / 100,

        surchTotal: Math.round(surchTotal * 100) / 100,

        clientBaselineAnnual,

        interflonAnnual,

        savingEuro,

        savingPct

      };

    });

    const scopeByLocation = computed(() => {

      const map = {};

      (ilacPoints.value || []).forEach(p => {

        const loc = p.location || p.system_name || p.sub_department || p.department || 'Afdeling Scope';

        map[loc] = (map[loc] || 0) + 1;

      });

      return Object.entries(map).map(([location, count]) => ({ location, count }));

    });


    // =========================================================================
    // DOORSMEER-MODULE (FASE 2: OPSTART / JAAR 1)
    // =========================================================================
    const doorsmerenItems = computed(() => {
      const savedList = (dossier.value?.fase2?.doorsmeren) || [];
      const savedMap = {};
      savedList.forEach(item => {
        const k = item.combo_key || item.product_name;
        if (k) savedMap[k] = item;
      });

      const prods = (dossier.value?.ilac_calculation?.aggregated_products) || [];
      return prods.map(p => {
        const key = p.combo_key || p.product_name;
        const saved = savedMap[key] || {};
        const enabled = saved.enabled === true;
        const mode = saved.mode || 'units';
        const input_val = saved.input_val !== undefined ? saved.input_val : (saved.value !== undefined ? saved.value : 0);
        const packaging = saved.packaging || p.packaging;
        const unit_price = saved.unit_price !== undefined ? Number(saved.unit_price) : (p.net_unit_price || p.base_unit_price || 0.0);
        const base_units = p.packages_needed || 0;
        const suggested_hours = Math.round((Number(p.single_pass_hours) || 0) * 100) / 100;
        const is_manual_hours = Boolean(saved.is_manual_hours);
        const hours = is_manual_hours && saved.hours !== undefined ? Math.max(0, Math.round((Number(saved.hours) || 0) * 100) / 100) : suggested_hours;

        let extra_units = 0;
        if (mode === 'percentage') {
          extra_units = Math.ceil((base_units * (Number(input_val) || 0)) / 100);
        } else {
          extra_units = Math.max(0, parseInt(input_val) || 0);
        }
        const line_total = enabled ? Math.round(extra_units * unit_price * 100) / 100 : 0.0;

        return {
          combo_key: key,
          product_name: p.product_name,
          article_nr: p.article_nr || '-',
          category: p.category || '',
          packaging: packaging,
          candidate_packagings: p.candidate_packagings || [],
          base_units: base_units,
          enabled: enabled,
          mode: mode,
          input_val: input_val,
          extra_units: extra_units,
          unit_price: unit_price,
          line_total: line_total,
          suggested_hours: suggested_hours,
          hours: hours,
          is_manual_hours: is_manual_hours
        };
      });
    });

    const ensureDoorsmerenTarget = (item) => {
      if (!dossier.value.fase2) dossier.value.fase2 = {};
      if (!dossier.value.fase2.doorsmeren) dossier.value.fase2.doorsmeren = [];
      let target = dossier.value.fase2.doorsmeren.find(d => (d.combo_key === item.combo_key || d.product_name === item.product_name));
      if (!target) {
        target = {
          combo_key: item.combo_key,
          product_name: item.product_name,
          article_nr: item.article_nr,
          packaging: item.packaging,
          unit_price: item.unit_price,
          base_units: item.base_units,
          enabled: item.enabled,
          mode: item.mode,
          input_val: item.input_val,
          suggested_hours: item.suggested_hours,
          hours: item.hours,
          is_manual_hours: item.is_manual_hours
        };
        dossier.value.fase2.doorsmeren.push(target);
      }
      return target;
    };

    const updateDoorsmerenItem = async (item, field, val) => {
      if (!dossier.value) return;
      const target = ensureDoorsmerenTarget(item);
      target[field] = val;
      if (field === 'packaging') {
        const cand = (item.candidate_packagings || []).find(c => (c.packaging_desc === val || c.packaging === val));
        if (cand && cand.unit_price) {
          target.unit_price = cand.unit_price;
        }
      }
      await saveDoorsmeren();
    };

    const updateDoorsmerenHours = async (item, rawVal) => {
      if (!dossier.value) return;
      const target = ensureDoorsmerenTarget(item);
      const parsed = Math.max(0, Math.round((parseFloat(rawVal) || 0) * 100) / 100);
      target.hours = parsed;
      target.is_manual_hours = true;
      await saveDoorsmeren();
    };

    const resetDoorsmerenHours = async (item) => {
      if (!dossier.value) return;
      const target = ensureDoorsmerenTarget(item);
      target.hours = item.suggested_hours || 0;
      target.is_manual_hours = false;
      await saveDoorsmeren();
    };

    const saveDoorsmeren = async () => {
      if (!dossier.value) return;
      const list = dossier.value.fase2?.doorsmeren || [];
      if (isCloudMode) {
        try {
          await recalculateAndSaveCloudDossier(false);
        } catch (e) {
          console.error('Cloud opslaan doorsmeren fout:', e);
        }
        return;
      }
      try {
        const res = await fetch('/api/dossier/doorsmeren/save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            customer: selectedCustomer.value,
            department: selectedDepartment.value,
            contract_name: selectedContract.value,
            doorsmeren: list
          })
        });
        const data = await res.json();
        if (res.ok && data.dossier) {
          dossier.value = data.dossier;
          if (data.dossier.fase2 && data.dossier.fase2.work_hours) {
            workHoursForm.value = { ...workHoursForm.value, ...data.dossier.fase2.work_hours };
          }
        }
      } catch (e) {
        console.error('Fout bij opslaan doorsmeren:', e);
      }
    };


    // =========================================================================
    // WYSIWYG EDITOR & SECTIE-UITSLUITINGEN VOOR CONTRACTVOORSTEL
    // =========================================================================
    const wysiwygEditor = ref(null);

    const formatWysiwyg = (cmd, val = null) => {
      if (wysiwygEditor.value) {
        wysiwygEditor.value.focus();
      }
      document.execCommand(cmd, false, val);
      if (wysiwygEditor.value) {
        editSectionModal.value.content = wysiwygEditor.value.innerHTML;
      }
    };

    const insertWysiwygTag = (tag) => {
      if (wysiwygEditor.value) {
        wysiwygEditor.value.focus();
      }
      document.execCommand('insertText', false, tag);
      if (wysiwygEditor.value) {
        editSectionModal.value.content = wysiwygEditor.value.innerHTML;
      }
    };

    const onWysiwygInput = (e) => {
      editSectionModal.value.content = e.target.innerHTML;
    };

    const renderSectionContent = (content, preserveTags = false) => {
      if (!content) return '';
      let str = String(content);
      if (!preserveTags) {
        const custName = dossier.value?.customer || 'Klant';
        const deptName = dossier.value?.department || 'Afdeling';
        const yrs = parseInt(calcYears.value) || 3;
        const durYears = `${yrs} Jaar`;
        const durMonths = `${yrs * 12}`;
        const totPoints = `${calculationSummary.value?.total_points || 0}`;
        const opslagPct = `${workHoursForm.value?.partner_surcharge_pct ?? 15}`;
        str = str.replace(/\[Klantnaam\]/gi, custName)
                 .replace(/\[Klant\]/gi, custName)
                 .replace(/\[Afdeling\]/gi, deptName)
                 .replace(/\[ContractduurMaanden\]/gi, durMonths)
                 .replace(/\[Contractduur\]/gi, durYears)
                 .replace(/\[AantalPunten\]/gi, totPoints)
                 .replace(/\[OpslagPct\]/gi, opslagPct);
      }
      if (!/<[a-z][\s\S]*>/i.test(str)) {
        str = str.replace(/\n/g, '<br>');
      }
      return str;
    };

    const isSectionExcluded = (key) => {
      if (!proposalData.value) return false;
      const list = proposalData.value.excluded_sections || [];
      return list.includes(key);
    };

    const toggleSectionExclusion = async (key) => {
      if (!proposalData.value) return;
      if (!proposalData.value.excluded_sections) proposalData.value.excluded_sections = [];
      const idx = proposalData.value.excluded_sections.indexOf(key);
      if (idx >= 0) {
        proposalData.value.excluded_sections.splice(idx, 1);
        showToast('Sectie hersteld in PDF export');
      } else {
        proposalData.value.excluded_sections.push(key);
        showToast('Sectie uitgesloten van PDF export');
      }
      await saveProposalConfig();
    };

    const isContractSpecificSection = (key) => {
      return ['huidige_situatie', 'waardepropositie'].includes(key);
    };

    const openEditSectionModal = (key, title, isLegal = false, targetMode = 'contract') => {

      if (isLegal && !isUnlocked.value) {

        showPasswordModal.value = true;

        showToast('Beheerderswachtwoord vereist om juridische voorwaarden aan te passen');

        return;

      }

      let currentContent = '';
      if (targetMode === 'suite_template') {
        const tpl = suiteSettings.value?.proposal_template || {};
        currentContent = tpl[key] !== undefined ? tpl[key] : (DEFAULT_PROPOSAL_TEXTS[key] || '');
      } else {
        const texts = proposalData.value.custom_texts || {};
        currentContent = texts[key] || '';
      }

      editSectionModal.value = {

        show: true,

        key,

        title,

        content: currentContent,

        isLegal,

        targetMode

      };

      nextTick(() => {

        if (wysiwygEditor.value) {

          // Preserve dynamic [Tags] when editing template or contract text
          wysiwygEditor.value.innerHTML = renderSectionContent(currentContent, true);

        }

      });

    };

    const saveSectionContent = async () => {

      if (wysiwygEditor.value) {

        editSectionModal.value.content = wysiwygEditor.value.innerHTML;

      }

      if (editSectionModal.value.targetMode === 'suite_template') {
        suiteSettings.value.proposal_template = suiteSettings.value.proposal_template || { ...DEFAULT_PROPOSAL_TEXTS };
        suiteSettings.value.proposal_template[editSectionModal.value.key] = editSectionModal.value.content;
        editSectionModal.value.show = false;
        await saveSuiteSettings(false);
        showToast('Standaard PDF-template sectie opgeslagen!');
        return;
      }

      if (!proposalData.value.custom_texts) proposalData.value.custom_texts = {};

      proposalData.value.custom_texts[editSectionModal.value.key] = editSectionModal.value.content;

      editSectionModal.value.show = false;

      await saveProposalConfig();

      showToast('Sectietekst opgeslagen!');

    };

    const saveProposalTextsAsGlobalTemplate = async () => {
      if (!isUnlocked.value) {
        showPasswordModal.value = true;
        showToast('Beheerderswachtwoord vereist om het globale template bij te werken');
        return;
      }
      if (!confirm('Huidige algemene teksten van dit voorstel opslaan als globale standaard voor alle nieuwe contracten?')) return;
      suiteSettings.value.proposal_template = suiteSettings.value.proposal_template || {};
      const currentTexts = proposalData.value?.custom_texts || {};
      PROPOSAL_SECTION_DEFS.forEach(s => {
        suiteSettings.value.proposal_template[s.key] = currentTexts[s.key] || DEFAULT_PROPOSAL_TEXTS[s.key] || '';
      });
      await saveSuiteSettings(false);
      showToast('Algemene teksten opgeslagen als Standaard PDF Template!');
    };

    const applyGlobalTemplateToProposal = async () => {
      if (!dossier.value) return;
      if (!confirm('Alle algemene template-teksten overnemen uit het globale PDF Template? (Cijfers en tabellen blijven ongewijzigd)')) return;
      await fetchSuiteSettings();
      const merged = getMergedDefaultProposalTexts();
      proposalData.value.custom_texts = { ...(proposalData.value.custom_texts || {}), ...merged };
      await saveProposalConfig();
      showToast('Standaard PDF Template overgenomen in dit contractvoorstel!');
    };

    const resetSuiteProposalTemplate = async () => {
      if (!confirm('Alle standaardteksten in Suite Instellingen terugzetten naar de fabrieksstandaard?')) return;
      suiteSettings.value.proposal_template = { ...DEFAULT_PROPOSAL_TEXTS };
      await saveSuiteSettings(false);
      showToast('PDF Voorstel Template hersteld naar standaard.');
    };

    const saveProposalConfig = async () => {

      if (!dossier.value) return;

      if (isCloudMode) {
        try {
          await CloudDB.saveDossierFull(selectedCustomer.value, selectedDepartment.value, selectedContract.value, dossier.value, false);
          showToast('Voorstelinstellingen opgeslagen!');
        } catch (e) {
          console.error('Cloud saveProposalConfig error:', e);
        }
        return;
      }

      try {

        const res = await fetch('/api/dossier/proposal/save', {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({

            customer: selectedCustomer.value,

            department: selectedDepartment.value,

            contract_name: selectedContract.value,

            proposal: dossier.value.proposal

          })

        });

        if (res.ok) {

          showToast('Voorstelinstellingen opgeslagen!');

        }

      } catch (e) {

        console.error('Fout bij opslaan voorstelinstellingen:', e);

      }

    };

    // Print Modes: 'proposal' (Fase 3 Klantvoorstel) vs 'calculation' (Interne Cijfercontrole)
    const printMode = ref('proposal');
    const showCalcPrintModal = ref(false);
    const calcPrintIncludePoints = ref(false);

    const openCalcPrintModal = () => {
      if (!dossier.value) return;
      printMode.value = 'calculation';
      showCalcPrintModal.value = true;
    };

    const closeCalcPrintModal = () => {
      showCalcPrintModal.value = false;
      printMode.value = 'proposal';
    };

    const executeCalcPrint = () => {
      printMode.value = 'calculation';
      nextTick(() => {
        window.print();
      });
    };

    const printProposal = () => {
      printMode.value = 'proposal';
      nextTick(() => {
        window.print();
      });
    };

    // Custom article modal in pricelist

    const submitCustomArticle = async () => {

      if (!customArticleForm.value.article_nr || !customArticleForm.value.product_name) {

        alert('Artikelnr en productnaam zijn verplicht.');

        return;

      }

      if (isCloudMode) {
        const newArt = {
          ...customArticleForm.value,
          tiers: [{ min_qty: 1, unit_price: parseFloat(customArticleForm.value.unit_price) || 0 }],
          is_custom: true
        };
        if (globalPriceList.value?.items) {
          globalPriceList.value.items.unshift(newArt);
          globalPriceList.value.total_items = globalPriceList.value.items.length;
          await CloudDB.setDoc('settings', 'global_pricelist', {
            name: 'global_pricelist',
            data_json: JSON.stringify(globalPriceList.value),
            updated_at: new Date().toISOString()
          });
        }
        await recalculateAndSaveCloudDossier(false);
        showAddCustomArticleModal.value = false;
        showToast(`Maatwerkartikel ${customArticleForm.value.article_nr} toegevoegd aan prijslijst!`);
        return;
      }

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/pricelist/add_custom`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify(customArticleForm.value)

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

          showAddCustomArticleModal.value = false;

          showToast(`Maatwerkartikel ${customArticleForm.value.article_nr} toegevoegd aan prijslijst!`);

        }

      } catch (err) {

        alert('Fout bij toevoegen maatwerkartikel');

      }

    };

    // Filtered lists

    const ilacPoints = computed(() => (dossier.value?.ilac_calculation?.points) || []);

    const globalPriceList = ref({ items: [], total_items: 0, filename: null, uploaded_at: null });

    const uploadingGlobalPriceList = ref(false);

    const fetchGlobalPriceList = async () => {
      if (isCloudMode) {
        try {
          const doc = await CloudDB.getDoc('settings', 'global_pricelist');
          if (doc && doc.data_json) {
            globalPriceList.value = JSON.parse(doc.data_json);
          }
          return;
        } catch (err) {
          console.error("Cloud global pricelist error:", err);
          return;
        }
      }
      try {
        const res = await fetch('/api/settings/global-pricelist');
        const data = await res.json();
        if (res.ok && data.pricelist) {
          globalPriceList.value = data.pricelist;
        }
      } catch (err) {
        console.error('Fout bij ophalen van globale prijslijst:', err);
      }
    };

    const globalPlFileInput = ref(null);

    const triggerGlobalPriceListUpload = () => {

      if (!isUnlocked.value) {

        showPasswordModal.value = true;

        showToast('Beheerderswachtwoord vereist om de globale prijslijst te uploaden');

        return;

      }

      if (globalPlFileInput.value) {

        globalPlFileInput.value.click();

      }

    };

    const onGlobalPriceListFileChange = async (event) => {

      if (!isUnlocked.value) {

        showPasswordModal.value = true;

        showToast('Beheerderswachtwoord vereist om de globale prijslijst te uploaden');

        if (event.target) event.target.value = '';

        return;

      }

      const file = event.target.files && event.target.files[0];

      if (!file) return;

      if (isCloudMode) {
        try {
          uploadingGlobalPriceList.value = true;
          const buf = await file.arrayBuffer();
          const parsed = ClientIlacEngine.parsePriceListWorkbook(buf, file.name);
          parsed.uploaded_at = new Date().toISOString();
          globalPriceList.value = parsed;
          await CloudDB.setDoc('settings', 'global_pricelist', {
            name: 'global_pricelist',
            data_json: JSON.stringify(parsed),
            updated_at: parsed.uploaded_at
          });
          showToast(`Globale prijslijst (${parsed.total_items} artikelen) geactiveerd!`);
          if (dossier.value) {
            await recalculateAndSaveCloudDossier(false);
          }
        } catch (e) {
          console.error('Cloud global pricelist upload error:', e);
          alert('Fout bij verwerken globale prijslijst: ' + (e.message || e));
        } finally {
          uploadingGlobalPriceList.value = false;
          event.target.value = '';
        }
        return;
      }

      const formData = new FormData();

      formData.append('file', file);

      try {

        uploadingGlobalPriceList.value = true;

        const res = await fetch('/api/settings/global-pricelist/upload', {

          method: 'POST',

          body: formData

        });

        const data = await res.json();

        if (res.ok && data.status === 'success') {

          globalPriceList.value = data.pricelist;

          showToast(data.message || 'Globale prijslijst geactiveerd!');

          if (selectedCustomer.value && selectedDepartment.value && selectedContract.value) {

            await openContract(selectedCustomer.value, selectedDepartment.value, selectedContract.value);

          }

        } else {

          alert(data.error || 'Fout bij uploaden van globale prijslijst');

        }

      } catch (e) {

        console.error(e);

        alert('Netwerkfout bij uploaden globale prijslijst');

      } finally {

        uploadingGlobalPriceList.value = false;

        event.target.value = '';

      }

    };

    const priceListItems = computed(() => {

      if (globalPriceList.value?.items && globalPriceList.value.items.length > 0) {

        return globalPriceList.value.items;

      }

      return (dossier.value?.price_list?.items) || [];

    });

    // Staffel Modal State

    const showStaffelModal = ref(false);

    const selectedStaffelItem = ref(null);

    const openStaffelModal = (item) => {

      if (!item) return;

      selectedStaffelItem.value = item;

      showStaffelModal.value = true;

    };

    const closeStaffelModal = () => {

      showStaffelModal.value = false;

      selectedStaffelItem.value = null;

    };

    // Global Pricelist Filtering & Pagination

    const globalPlSearch = ref('');

    const globalPlCategory = ref('');

    const globalPlPage = ref(1);

    const globalPlPerPage = ref(50);

    const globalPriceListCategories = computed(() => {

      const cats = new Set();

      (priceListItems.value || []).forEach(it => {

        if (it.category && String(it.category).trim()) {

          cats.add(String(it.category).trim());

        }

      });

      return Array.from(cats).sort();

    });

    const filteredGlobalPriceList = computed(() => {

      let list = priceListItems.value || [];

      const cat = globalPlCategory.value.trim().toLowerCase();

      if (cat) {

        list = list.filter(it => (it.category || '').toLowerCase() === cat);

      }

      const q = globalPlSearch.value.trim().toLowerCase();

      if (q) {

        list = list.filter(it => {

          const art = String(it.article_nr || '').toLowerCase();

          const name = String(it.description || it.product_name || '').toLowerCase();

          const pkg = String(it.packaging || it.content || '').toLowerCase();

          const category = String(it.category || '').toLowerCase();

          return art.includes(q) || name.includes(q) || pkg.includes(q) || category.includes(q);

        });

      }

      return list;

    });

    const totalGlobalPlPages = computed(() => {

      return Math.max(1, Math.ceil(filteredGlobalPriceList.value.length / globalPlPerPage.value));

    });

    const paginatedGlobalPriceList = computed(() => {

      const start = (globalPlPage.value - 1) * globalPlPerPage.value;

      return filteredGlobalPriceList.value.slice(start, start + globalPlPerPage.value);

    });

    const setGlobalPlPage = (newPage) => {

      if (newPage >= 1 && newPage <= totalGlobalPlPages.value) {

        globalPlPage.value = newPage;

      }

    };

    const aggregatedProducts = computed(() => (dossier.value?.ilac_calculation?.aggregated_products) || []);

    const manualItems = computed(() => (dossier.value?.ilac_calculation?.manual_items) || []);

    const calculationSummary = computed(() => (dossier.value?.ilac_calculation?.summary) || {});

    const uniqueDepartments = computed(() => {

      const depts = new Set();

      ilacPoints.value.forEach(p => {

        if (p.department) depts.add(p.department);

      });

      return Array.from(depts);

    });

    const filteredILACPoints = computed(() => {

      let list = ilacPoints.value;

      if (pointsDeptFilter.value !== 'all') {

        list = list.filter(p => p.department === pointsDeptFilter.value);

      }

      if (pointsSearch.value.trim()) {

        const q = pointsSearch.value.trim().toLowerCase();

        list = list.filter(p => {

          return (p.machine && p.machine.toLowerCase().includes(q)) ||

                 (p.machine_part && p.machine_part.toLowerCase().includes(q)) ||

                 (p.maintenance_part && p.maintenance_part.toLowerCase().includes(q)) ||

                 (p.product_name && p.product_name.toLowerCase().includes(q)) ||

                 (p.location && p.location.toLowerCase().includes(q));

        });

      }

      return list;

    });

    const uniquePriceCategories = computed(() => {

      const cats = new Set();

      priceListItems.value.forEach(item => {

        if (item.category) cats.add(item.category);

      });

      return Array.from(cats);

    });

    const filteredPriceListItems = computed(() => {

      let list = priceListItems.value;

      if (priceCategoryFilter.value !== 'all') {

        list = list.filter(p => p.category === priceCategoryFilter.value);

      }

      if (priceSearch.value.trim()) {

        const q = priceSearch.value.trim().toLowerCase();

        list = list.filter(p => {

          return (p.product_name && p.product_name.toLowerCase().includes(q)) ||

                 (p.article_nr && p.article_nr.toLowerCase().includes(q)) ||

                 (p.description && p.description.toLowerCase().includes(q));

        });

      }

      return list;

    });

    // Renewal Concept methods

    const renewalTasks = computed(() => (dossier.value?.renewal_concept?.tasks) || []);

    const generateRenewalConcept = async () => {

      if (!dossier.value) return;

      generatingRenewal.value = true;

      if (isCloudMode) {
        try {
          const pts = dossier.value?.ilac_calculation?.points || [];
          const tasks = [];
          pts.forEach((pt, idx) => {
            (pt.tasks || []).forEach((t, tIdx) => {
              tasks.push({
                task_key: `${idx}_${tIdx}`,
                machine: pt.machine_name || pt.asset || 'Installatie',
                point_name: pt.point_name || pt.lubrication_point || '',
                product: pt.product_name || '',
                task_name: t.task_name || '',
                interval_days: t.interval_days || 365,
                include_in_concept: true
              });
            });
          });
          dossier.value.renewal_concept = {
            ...renewalForm.value,
            generated_at: new Date().toISOString(),
            tasks
          };
          await CloudDB.saveDossierFull(selectedCustomer.value, selectedDepartment.value, selectedContract.value, dossier.value, false);
          showToast('Concept contractverlenging gegenereerd!');
        } catch (err) {
          alert('Fout bij genereren verlengingsconcept in cloud');
        } finally {
          generatingRenewal.value = false;
        }
        return;
      }

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/renewal/create_concept`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify(renewalForm.value)

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

          showToast('Concept contractverlenging gegenereerd!');

        }

      } catch (err) {

        alert('Fout bij genereren verlengingsconcept');

      } finally {

        generatingRenewal.value = false;

      }

    };

    const toggleRenewalTask = async (taskKey, includeInConcept) => {

      if (!dossier.value) return;

      if (isCloudMode) {
        const tasks = dossier.value?.renewal_concept?.tasks || [];
        const t = tasks.find(x => x.task_key === taskKey);
        if (t) t.include_in_concept = !!includeInConcept;
        await CloudDB.saveDossierFull(selectedCustomer.value, selectedDepartment.value, selectedContract.value, dossier.value, false);
        return;
      }

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(selectedCustomer.value)}/${encodeURIComponent(selectedDepartment.value)}/${encodeURIComponent(selectedContract.value)}/renewal/toggle_task`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({ task_key: taskKey, include_in_concept: includeInConcept })

        });

        const data = await res.json();

        if (res.ok) {

          dossier.value = data.dossier;

        }

      } catch (err) {

        console.error('Fout bij toggle taak:', err);

      }

    };

    // =========================================================================

    // LIFECYCLE

    // =========================================================================

        // =========================================================================

    // SUITE-WIDE GLOBAL SETTINGS MODAL

    // =========================================================================

    const showSuiteSettingsModal = ref(false);

    const suiteSettingsTab = ref('pricelist'); // 'pricelist', 'packages', 'indexation', 'surcharge'

    const suiteSettings = ref({

      indexation: { active: false, percentage: 3.5, type: 'general', categories: ['Olien ', 'Food Olien', 'Vetten', 'Food Vetten', 'Reinigers'], effective_date: '', note: '', log: [] },

      temporary_surcharge: { active: false, percentage: 5.0, name: 'Grondstoffentoeslag Olie (Straat van Hormuz)', categories: ['Olien ', 'Food Olien', 'Vetten', 'Food Vetten'] },

      proposal_template: { ...DEFAULT_PROPOSAL_TEXTS }

    });

    const savingSuiteSettings = ref(false);

    const fetchSuiteSettings = async () => {
      if (isCloudMode) {
        try {
          const doc = await CloudDB.getDoc('settings', 'global_settings');
          if (doc && doc.data_json) {
            const parsedS = JSON.parse(doc.data_json);
            parsedS.proposal_template = { ...DEFAULT_PROPOSAL_TEXTS, ...(parsedS.proposal_template || {}) };
            suiteSettings.value = parsedS;
          }
          return;
        } catch (err) {
          console.error("Cloud suite settings error:", err);
          return;
        }
      }
      try {
        const res = await fetch('/api/settings/suite');
        const data = await res.json();
        if (res.ok && data.settings) {
          data.settings.proposal_template = { ...DEFAULT_PROPOSAL_TEXTS, ...(data.settings.proposal_template || {}) };
          suiteSettings.value = data.settings;
        }
      } catch (e) {
        console.error('Fout bij ophalen suite-instellingen:', e);
      }
    };

    const openSuiteSettingsModal = async (initialTab = 'pricelist') => {

      suiteSettingsTab.value = initialTab;

      await Promise.all([

        fetchGlobalPriceList(),

        fetchStandardPackages(),

        fetchSuiteSettings()

      ]);

      showSuiteSettingsModal.value = true;

    };

    const deleteSuiteIndexationEntry = (idx) => {

      if (!confirm("Weet u zeker dat u deze globale indexatiemutatie uit de suite-historie wilt verwijderen?")) return;

      if (suiteSettings.value?.indexation?.log && suiteSettings.value.indexation.log[idx] !== undefined) {

        suiteSettings.value.indexation.log.splice(idx, 1);

        saveSuiteSettings();

      }

    };

    const saveSuiteSettings = async (closeModal = true) => {

      try {

        savingSuiteSettings.value = true;

        // Append to suite indexation log if newly indexed

        if (suiteSettings.value?.indexation?.active && Number(suiteSettings.value.indexation.percentage) > 0) {

          const logEntry = {

            id: 'suite_idx_' + Date.now(),

            timestamp: new Date().toLocaleString('nl-NL'),

            effective_date: suiteSettings.value.indexation.effective_date || new Date().toISOString().split('T')[0],

            percentage: Number(suiteSettings.value.indexation.percentage),

            type: suiteSettings.value.indexation.type || 'general',

            categories: suiteSettings.value.indexation.categories || [],

            note: suiteSettings.value.indexation.note || 'Suite-brede indexering'

          };

          if (!Array.isArray(suiteSettings.value.indexation.log)) {

            suiteSettings.value.indexation.log = [];

          }

          suiteSettings.value.indexation.log.unshift(logEntry);

        }

        if (isCloudMode) {
          await CloudDB.setDoc('settings', 'global_settings', {
            name: 'global_settings',
            data_json: JSON.stringify(suiteSettings.value),
            updated_at: new Date().toISOString()
          });
          showToast('Suite-instellingen opgeslagen en gesynchroniseerd!');
          if (closeModal) showSuiteSettingsModal.value = false;
          if (dossier.value) {
            await recalculateAndSaveCloudDossier(false);
          }
          return;
        }

        const res = await fetch('/api/settings/suite', {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({ settings: suiteSettings.value, apply_to_all_contracts: true })

        });

        const data = await res.json();

        if (res.ok) {

          showToast('Suite-instellingen opgeslagen en gesynchroniseerd!');

          if (closeModal) showSuiteSettingsModal.value = false;

          if (selectedCustomer.value && selectedDepartment.value && selectedContract.value) {

            await openContract(selectedCustomer.value, selectedDepartment.value, selectedContract.value);

          }

        } else {

          alert(data.error || 'Fout bij opslaan suite-instellingen');

        }

      } catch (e) {

        alert('Netwerkfout bij opslaan suite-instellingen');

      } finally {

        savingSuiteSettings.value = false;

      }

    };

    // =========================================================================

    // PROJECT OPVOLGING & P&L TRACKING DASHBOARD STATE & METHODS

    // =========================================================================

    const activeTrackingTab = ref('cockpit');

    const selectedComparisonYear = ref('all');

    const productsComparisonSearch = ref('');

    const productsComparisonStatusFilter = ref('all');

    const activeHoursSubtab = ref('partner_regular');

    const trackingCustomer = ref('');

    const trackingDepartment = ref('');

    const trackingContract = ref('');

    const trackingData = ref(null);

    const trackingPnl = ref(null);

    const loadingTracking = ref(false);

    // Modals

    const showAcceptContractModal = ref(false);

    const acceptingContract = ref(false);

    const acceptForm = ref({

      customer: '',

      department: '',

      contract_name: '',

      version_tag: 'Huidige Werkversie',

      duration_years: 3,

      signed_date: new Date().toISOString().substring(0, 10),

      start_date: new Date().toISOString().substring(0, 10),

      agreed_monthly_fee: 0,

      agreed_modules: {

        execution_work: true,

        project_management: true,

        ilac_license: true,

        oil_analysis: true

      },

      notes: ''

    });

    const showUnlockCalcModal = ref(false);

    const unlockingCalc = ref(false);

    const unlockPassword = ref('');

    const unlockAgreed = ref(false);

    const unlockNote = ref('');

    const unlockTarget = ref({ customer: '', department: '', contract_name: '' });

    const showAddDeliveryModal = ref(false);

    const savingDelivery = ref(false);

    const newDeliveryForm = ref({

      date: new Date().toISOString().substring(0, 10),

      bon_so: '',

      product_pack: '',

      qty: 1,

      content_per_pack: 1,

      purchase_unit: 0,

      sales_unit: 0,

      year: 1,

      in_fee: true

    });

    const showAddHoursModal = ref(false);

    const savingHours = ref(false);

    const newHoursForm = ref({

      category: 'partner_regular',

      date: new Date().toISOString().substring(0, 10),

      year: 1,

      technician: '',

      consultant: '',

      so_af: '',

      hours: 8,

      travel_days: 1,

      description: ''

    });

    const showAddOutOfFeeModal = ref(false);

    const savingOutOfFee = ref(false);

    const newOutOfFeeForm = ref({

      date: new Date().toISOString().substring(0, 10),

      order_nr: '',

      client_ref: '',

      description: '',

      sales_amount: 0,

      purchase_amount: 0,

      reason: ''

    });

    // =========================================================================

    // VOORZIEN VS GELEVERD (PRODUCTEN VERGELIJKING) COMPUTEDS

    // =========================================================================

    const productsComparisonCards = computed(() => {

      const prods = (trackingData.value && trackingData.value.products_comparison) || [];

      const yr = selectedComparisonYear.value;

      const q = productsComparisonSearch.value.trim().toLowerCase();

      const statusFilter = productsComparisonStatusFilter.value;

      return prods.map(item => {

        let plan = 0;

        let deliv = 0;

        if (yr === '1') {

          plan = Number(item.j1_val) || 0;

          deliv = Number(item.deliv_j1 !== undefined ? item.deliv_j1 : item.deliv_val) || 0;

        } else if (yr === '2') {

          plan = Number(item.j2_val) || 0;

          deliv = Number(item.deliv_j2) || 0;

        } else if (yr === '3') {

          plan = Number(item.j3_val) || 0;

          deliv = Number(item.deliv_j3) || 0;

        } else {

          plan = Number(item.total_val) || 0;

          deliv = Number(item.deliv_val) || 0;

        }

        const inFee = Number(item.in_fee_val) || 0;

        const extra = Number(item.extra_val) || 0;

        const diff = Math.round((plan - deliv) * 100) / 100;

        const pct = plan > 0 ? Math.round((deliv / plan) * 1000) / 10 : (deliv > 0 ? 100 : 0);

        let statusText = '';

        let statusKey = '';

        let statusBadgeClass = '';

        if (deliv === 0 && plan > 0) {

          statusText = 'Nog niet geleverd';

          statusKey = 'not_delivered';

          statusBadgeClass = 'bg-slate-100 text-slate-600 border border-slate-200';

        } else if (pct > 105) {

          statusText = `Oververbruik (+${Math.round(pct - 100)}%)`;

          statusKey = 'alert';

          statusBadgeClass = 'bg-rose-100 text-rose-800 border border-rose-300 font-bold';

        } else if (pct >= 75) {

          statusText = `Op plan (${Math.round(pct)}%)`;

          statusKey = 'on_plan';

          statusBadgeClass = 'bg-emerald-100 text-emerald-800 border border-emerald-300 font-bold';

        } else {

          statusText = `<75% geleverd (${Math.round(pct)}%)`;

          statusKey = 'in_progress';

          statusBadgeClass = 'bg-sky-100 text-sky-800 border border-sky-300 font-semibold';

        }

        return {

          ...item,

          planVal: plan,

          delivVal: deliv,

          inFeeVal: inFee,

          extraVal: extra,

          diffVal: diff,

          pct: pct,

          statusText: statusText,

          statusKey: statusKey,

          statusBadgeClass: statusBadgeClass

        };

      }).filter(card => {

        if (q) {

          const matchName = (card.product || '').toLowerCase().includes(q);

          const matchCat = (card.category || '').toLowerCase().includes(q);

          if (!matchName && !matchCat) return false;

        }

        if (statusFilter !== 'all') {

          if (card.statusKey !== statusFilter) return false;

        }

        return true;

      });

    });

    const comparisonTotals = computed(() => {

      const cards = productsComparisonCards.value;

      const totalPlan = cards.reduce((sum, c) => sum + (c.planVal || 0), 0);

      const totalDeliv = cards.reduce((sum, c) => sum + (c.delivVal || 0), 0);

      const diff = Math.round((totalPlan - totalDeliv) * 100) / 100;

      const pct = totalPlan > 0 ? Math.round((totalDeliv / totalPlan) * 100) : 0;

      const overAlerts = cards.filter(c => c.statusKey === 'alert').length;

      return {

        planned: totalPlan,

        delivered: totalDeliv,

        diff: diff,

        pct: pct,

        overAlerts: overAlerts,

        totalItems: cards.length

      };

    });

    // Navigation to Project Opvolging

    const openProjectTracking = async (customer, department, contract_name) => {
      trackingCustomer.value = customer;
      trackingDepartment.value = department;
      trackingContract.value = contract_name;
      loadingTracking.value = true;
      if (isCloudMode) {
        try {
          const docId = `${customer}__${department}__${contract_name}`.replace(/[\/\s]/g, '_');
          const docData = await CloudDB.getDoc('dossiers', docId);
          if (docData) {
            let dJson = {};
            if (docData.dossier_json) {
              try { dJson = JSON.parse(docData.dossier_json); } catch (e) { dJson = docData; }
            } else {
              dJson = docData;
            }
            trackingData.value = dJson.tracking || {};
            trackingPnl.value = (dJson.tracking && dJson.tracking.pnl_summary) || {};
            activeTrackingTab.value = 'cockpit';
            currentView.value = 'project_tracking';
            loadingTracking.value = false;
            return;
          } else {
            alert('Contractdossier niet gevonden voor opvolging.');
            loadingTracking.value = false;
            return;
          }
        } catch (err) {
          console.error("Cloud openProjectTracking error:", err);
          alert('Fout bij openen opvolging: ' + err.message);
          loadingTracking.value = false;
          return;
        }
      }
      try {
        const res = await fetch(`/api/contract/${encodeURIComponent(customer)}/${encodeURIComponent(department)}/${encodeURIComponent(contract_name)}/tracking`);
        if (res.ok) {
          const data = await res.json();
          trackingData.value = data.tracking || {};
          trackingPnl.value = data.pnl || (data.tracking && data.tracking.pnl_summary) || {};
          activeTrackingTab.value = 'cockpit';
          currentView.value = 'project_tracking';
        } else {
          alert('Kon opvolgingsgegevens niet ophalen.');
        }
      } catch (err) {
        console.error(err);
        alert('Fout bij ophalen projectopvolging.');
      } finally {
        loadingTracking.value = false;
      }
    };

    const refreshTracking = async () => {
      if (!trackingCustomer.value || !trackingDepartment.value || !trackingContract.value) return;
      if (isCloudMode) {
        await openProjectTracking(trackingCustomer.value, trackingDepartment.value, trackingContract.value);
        return;
      }
      try {
        const res = await fetch(`/api/contract/${encodeURIComponent(trackingCustomer.value)}/${encodeURIComponent(trackingDepartment.value)}/${encodeURIComponent(trackingContract.value)}/tracking`);
        if (res.ok) {
          const data = await res.json();
          trackingData.value = data.tracking || {};
          trackingPnl.value = data.pnl || (data.tracking && data.tracking.pnl_summary) || {};
        }
      } catch (e) {
        console.error('Fout bij vernieuwen tracking:', e);
      }
    };

    // Contract Accepteren & Bevriezen

    const openAcceptContractModal = (customer, department, contract_name, contractObj = null) => {

      acceptForm.value.customer = customer;

      acceptForm.value.department = department;

      acceptForm.value.contract_name = contract_name;

      acceptForm.value.version_tag = 'Huidige Werkversie';

      acceptForm.value.duration_years = (contractObj && contractObj.duration_years) || 3;

      acceptForm.value.agreed_monthly_fee = (contractObj && (contractObj.monthly_fee || contractObj.calculated_fee)) || 0;

      acceptForm.value.signed_date = new Date().toISOString().substring(0, 10);

      acceptForm.value.start_date = new Date().toISOString().substring(0, 10);

      acceptForm.value.notes = '';

      acceptForm.value.agreed_modules = {

        execution_work: true,

        project_management: true,

        ilac_license: true,

        oil_analysis: true

      };

      showAcceptContractModal.value = true;

    };

    const submitAcceptContract = async () => {
      if (!acceptAgreed.value) {
        alert('Vink het selectievakje aan om de voorwaarden te accepteren.');
        return;
      }
      if (!acceptForm.value.approver_name || !acceptForm.value.password) {
        alert('Vul uw naam en het beheerderswachtwoord in.');
        return;
      }
      acceptingContract.value = true;
      if (isCloudMode) {
        const val = (acceptForm.value.password || '').trim();
        const valid = ['1nt3rfl0n', 'laas2026', 'Interflon2026'];
        if (!valid.includes(val)) {
          alert('Onjuist beheerderswachtwoord.');
          acceptingContract.value = false;
          return;
        }
        try {
          const docId = `${acceptForm.value.customer}__${acceptForm.value.department}__${acceptForm.value.contract_name}`.replace(/[\/\s]/g, '_');
          const docData = await CloudDB.getDoc('dossiers', docId);
          if (docData) {
            let dJson = {};
            if (docData.dossier_json) {
              try { dJson = JSON.parse(docData.dossier_json); } catch (e) { dJson = docData; }
            } else {
              dJson = docData;
            }
            dJson.status = 'Actief';
            dJson.prices_frozen = true;
            dJson.acceptance = {
              approver_name: acceptForm.value.approver_name,
              approver_role: acceptForm.value.approver_role,
              approved_at: new Date().toISOString(),
              remarks: acceptForm.value.remarks
            };
            dJson.tracking = dJson.tracking || {
              deliveries: [],
              hours_records: [],
              monthly_fees: [],
              audit_notes: []
            };
            await CloudDB.updateDoc('dossiers', docId, {
              status: 'Actief',
              prices_frozen: true,
              dossier_json: JSON.stringify(dJson)
            });
          }
          showAcceptContractModal.value = false;
          showToast('Contract geaccepteerd! Calculatie is bevroren en opvolging geactiveerd.', 'success');
          await fetchHierarchy();
          await openProjectTracking(acceptForm.value.customer, acceptForm.value.department, acceptForm.value.contract_name);
        } catch (err) {
          console.error("Cloud accept error:", err);
          alert('Fout bij accepteren van contract: ' + err.message);
        } finally {
          acceptingContract.value = false;
        }
        return;
      }
      try {
        const res = await fetch(`/api/contract/${encodeURIComponent(acceptForm.value.customer)}/${encodeURIComponent(acceptForm.value.department)}/${encodeURIComponent(acceptForm.value.contract_name)}/accept`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(acceptForm.value)
        });
        const result = await res.json();
        if (res.ok) {
          showAcceptContractModal.value = false;
          showToast('Contract geaccepteerd! Calculatie is bevroren en opvolging geactiveerd.', 'success');
          await fetchHierarchy();
          await openProjectTracking(acceptForm.value.customer, acceptForm.value.department, acceptForm.value.contract_name);
        } else {
          alert(result.error || 'Fout bij accepteren van contract');
        }
      } catch (e) {
        console.error(e);
        alert('Netwerkfout bij accepteren van contract');
      } finally {
        acceptingContract.value = false;
      }
    };

    const handleOpenLockedContract = (customer, department, contract_name, con) => {

      if (con && (con.prices_frozen || con.status === 'Actief')) {

        unlockTarget.value = { customer, department, contract_name };

        unlockPassword.value = '';

        unlockAgreed.value = false;

        unlockNote.value = '';

        showUnlockCalcModal.value = true;

      } else {

        openContract(customer, department, contract_name);

      }

    };

    const submitUnlockCalculation = async () => {
      if (!unlockAgreed.value) {
        alert('U dient het vakje aan te vinken om te bevestigen dat u de calculatie wilt ontgrendelen.');
        return;
      }
      if (!unlockPassword.value) {
        alert('Voer het beheerderswachtwoord in.');
        return;
      }
      unlockingCalc.value = true;
      if (isCloudMode) {
        const val = (unlockPassword.value || '').trim();
        const valid = ['1nt3rfl0n', 'laas2026', 'Interflon2026'];
        if (!valid.includes(val)) {
          alert('Onjuist beheerderswachtwoord.');
          unlockingCalc.value = false;
          return;
        }
        try {
          const docId = `${unlockTarget.value.customer}__${unlockTarget.value.department}__${unlockTarget.value.contract_name}`.replace(/[\/\s]/g, '_');
          const docData = await CloudDB.getDoc('dossiers', docId);
          if (docData) {
            let dJson = {};
            if (docData.dossier_json) {
              try { dJson = JSON.parse(docData.dossier_json); } catch (e) { dJson = docData; }
            } else {
              dJson = docData;
            }
            dJson.prices_frozen = false;
            dJson.unlock_log = dJson.unlock_log || [];
            dJson.unlock_log.push({
              date: new Date().toISOString(),
              note: unlockNote.value || 'Ontgrendeld via Cloud Beheer'
            });
            await CloudDB.updateDoc('dossiers', docId, {
              prices_frozen: false,
              dossier_json: JSON.stringify(dJson)
            });
          }
          showUnlockCalcModal.value = false;
          showToast('Calculatie ontgrendeld met beheerdersrecht.', 'success');
          await openContract(unlockTarget.value.customer, unlockTarget.value.department, unlockTarget.value.contract_name);
        } catch (err) {
          console.error("Cloud unlock error:", err);
          alert('Fout bij ontgrendelen: ' + err.message);
        } finally {
          unlockingCalc.value = false;
        }
        return;
      }
      try {
        const res = await fetch(`/api/contract/${encodeURIComponent(unlockTarget.value.customer)}/${encodeURIComponent(unlockTarget.value.department)}/${encodeURIComponent(unlockTarget.value.contract_name)}/unlock-calculation`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            password: unlockPassword.value,
            agreed_warning: unlockAgreed.value,
            note: unlockNote.value
          })
        });
        const result = await res.json();
        if (res.ok) {
          showUnlockCalcModal.value = false;
          showToast('Calculatie ontgrendeld met beheerdersrecht.', 'success');
          await fetchHierarchy();
          await openContract(unlockTarget.value.customer, unlockTarget.value.department, unlockTarget.value.contract_name);
        } else {
          alert(result.error || 'Onjuist wachtwoord of fout bij ontgrendelen.');
        }
      } catch (e) {
        console.error(e);
        alert('Netwerkfout bij ontgrendelen calculatie.');
      } finally {
        unlockingCalc.value = false;
      }
    };

    const openAddDeliveryModal = () => {

      newDeliveryForm.value = {

        date: new Date().toISOString().substring(0, 10),

        bon_so: '',

        product_pack: '',

        qty: 1,

        content_per_pack: 1,

        purchase_unit: 0,

        sales_unit: 0,

        year: 1,

        in_fee: true

      };

      showAddDeliveryModal.value = true;

    };

    const submitAddDelivery = async () => {
      if (!newDeliveryForm.value.product_pack) {
        alert('Vul omschrijving/product in');
        return;
      }
      if (isCloudMode) {
        try {
          const docId = `${trackingCustomer.value}__${trackingDepartment.value}__${trackingContract.value}`.replace(/[\/\s]/g, '_');
          const docData = await CloudDB.getDoc('dossiers', docId);
          if (docData) {
            let dJson = {};
            if (docData.dossier_json) {
              try { dJson = JSON.parse(docData.dossier_json); } catch (e) { dJson = docData; }
            } else {
              dJson = docData;
            }
            dJson.tracking = dJson.tracking || { deliveries: [] };
            dJson.tracking.deliveries = dJson.tracking.deliveries || [];
            const newDelivery = {
              id: 'del_' + Date.now(),
              date: newDeliveryForm.value.date || new Date().toISOString().substring(0, 10),
              item_type: newDeliveryForm.value.item_type || 'Smeermiddel',
              article_nr: newDeliveryForm.value.article_nr || '',
              product_pack: newDeliveryForm.value.product_pack,
              category: newDeliveryForm.value.category || 'Smeermiddelen',
              qty: parseInt(newDeliveryForm.value.qty || 1, 10),
              net_unit_price: parseFloat(newDeliveryForm.value.net_unit_price || 0),
              purchase_unit: parseFloat(newDeliveryForm.value.purchase_unit || 0),
              notes: newDeliveryForm.value.notes || ''
            };
            dJson.tracking.deliveries.push(newDelivery);
            await CloudDB.updateDoc('dossiers', docId, { dossier_json: JSON.stringify(dJson) });
            trackingData.value = dJson.tracking;
            showAddDeliveryModal.value = false;
            showToast('Levering toegevoegd!', 'success');
          }
        } catch (e) {
          console.error("Cloud add delivery error:", e);
          alert('Fout bij toevoegen levering: ' + e.message);
        }
        return;
      }
      try {
        const res = await fetch(`/api/contract/${encodeURIComponent(trackingCustomer.value)}/${encodeURIComponent(trackingDepartment.value)}/${encodeURIComponent(trackingContract.value)}/tracking/delivery`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(newDeliveryForm.value)
        });
        const result = await res.json();
        if (res.ok) {
          trackingData.value = result.tracking;
          trackingPnl.value = result.pnl || (result.tracking && result.tracking.pnl_summary) || {};
          showAddDeliveryModal.value = false;
          showToast('Levering toegevoegd!', 'success');
        } else {
          alert(result.error || 'Fout bij toevoegen levering');
        }
      } catch (e) {
        console.error(e);
        alert('Netwerkfout bij toevoegen levering');
      }
    };

    const deleteDelivery = async (itemId) => {
      if (!confirm('Weet u zeker dat u deze levering wilt verwijderen?')) return;
      if (isCloudMode) {
        try {
          const docId = `${trackingCustomer.value}__${trackingDepartment.value}__${trackingContract.value}`.replace(/[\/\s]/g, '_');
          const docData = await CloudDB.getDoc('dossiers', docId);
          if (docData) {
            let dJson = {};
            if (docData.dossier_json) {
              try { dJson = JSON.parse(docData.dossier_json); } catch (e) { dJson = docData; }
            } else {
              dJson = docData;
            }
            if (dJson.tracking && dJson.tracking.deliveries) {
              dJson.tracking.deliveries = dJson.tracking.deliveries.filter(d => d.id !== itemId);
              await CloudDB.updateDoc('dossiers', docId, { dossier_json: JSON.stringify(dJson) });
              trackingData.value = dJson.tracking;
              showToast('Levering verwijderd.', 'info');
            }
          }
        } catch (e) {
          console.error("Cloud delete delivery error:", e);
          alert('Fout bij verwijderen levering: ' + e.message);
        }
        return;
      }
      try {
        const res = await fetch(`/api/contract/${encodeURIComponent(trackingCustomer.value)}/${encodeURIComponent(trackingDepartment.value)}/${encodeURIComponent(trackingContract.value)}/tracking/delivery/${encodeURIComponent(itemId)}`, {
          method: 'DELETE'
        });
        const result = await res.json();
        if (res.ok) {
          trackingData.value = result.tracking;
          trackingPnl.value = result.pnl || (result.tracking && result.tracking.pnl_summary) || {};
          showToast('Levering verwijderd.', 'info');
        } else {
          alert(result.error || 'Fout bij verwijderen levering');
        }
      } catch (e) {
        console.error(e);
        alert('Netwerkfout bij verwijderen levering');
      }
    };

    const openAddHoursModal = (cat = 'partner_regular') => {

      newHoursForm.value = {

        category: cat || activeHoursSubtab.value || 'partner_regular',

        date: new Date().toISOString().substring(0, 10),

        year: 1,

        technician: '',

        consultant: '',

        so_af: '',

        hours: 8,

        travel_days: 1,

        description: ''

      };

      showAddHoursModal.value = true;

    };

    const submitAddHours = async () => {

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(trackingCustomer.value)}/${encodeURIComponent(trackingDepartment.value)}/${encodeURIComponent(trackingContract.value)}/tracking/hours`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify(newHoursForm.value)

        });

        const result = await res.json();

        if (res.ok) {

          trackingData.value = result.tracking;

          trackingPnl.value = result.pnl || (result.tracking && result.tracking.pnl_summary) || {};

          showAddHoursModal.value = false;

          showToast('Uren geregistreerd!', 'success');

        } else {

          alert(result.error || 'Fout bij opslaan uren');

        }

      } catch (e) {

        console.error(e);

        alert('Netwerkfout bij opslaan uren');

      }

    };

    const deleteHours = async (category, itemId) => {

      if (!confirm('Weet u zeker dat u deze urenregistratie wilt verwijderen?')) return;

      if (isCloudMode) {
        try {
          const docId = CloudDB.makeDocId(trackingCustomer.value, trackingDepartment.value, trackingContract.value);
          const docData = await CloudDB.getDoc('dossiers', docId);
          if (docData) {
            let dJson = docData.dossier_json ? JSON.parse(docData.dossier_json) : docData;
            dJson.tracking = dJson.tracking || {};
            dJson.tracking.hours_log = dJson.tracking.hours_log || {};
            if (Array.isArray(dJson.tracking.hours_log[category])) {
              dJson.tracking.hours_log[category] = dJson.tracking.hours_log[category].filter(x => x.id !== itemId);
            }
            await CloudDB.updateDoc('dossiers', docId, { dossier_json: JSON.stringify(dJson) });
            trackingData.value = dJson.tracking;
            showToast('Urenregel verwijderd.', 'info');
          }
        } catch (e) {
          alert('Fout bij verwijderen urenregel in cloud');
        }
        return;
      }

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(trackingCustomer.value)}/${encodeURIComponent(trackingDepartment.value)}/${encodeURIComponent(trackingContract.value)}/tracking/hours/${encodeURIComponent(category)}/${encodeURIComponent(itemId)}`, {

          method: 'DELETE'

        });

        const result = await res.json();

        if (res.ok) {

          trackingData.value = result.tracking;

          trackingPnl.value = result.pnl || (result.tracking && result.tracking.pnl_summary) || {};

          showToast('Urenregel verwijderd.', 'info');

        } else {

          alert(result.error || 'Fout bij verwijderen urenregel');

        }

      } catch (e) {

        console.error(e);

        alert('Netwerkfout bij verwijderen urenregel');

      }

    };

    // Facturatie Maand Toggle

    const toggleInvoiceMonth = async (monthIndex, currentInvoiced) => {

      if (isCloudMode) {
        try {
          const docId = CloudDB.makeDocId(trackingCustomer.value, trackingDepartment.value, trackingContract.value);
          const docData = await CloudDB.getDoc('dossiers', docId);
          if (docData) {
            let dJson = docData.dossier_json ? JSON.parse(docData.dossier_json) : docData;
            dJson.tracking = dJson.tracking || {};
            dJson.tracking.invoicing = dJson.tracking.invoicing || {};
            dJson.tracking.invoicing[String(monthIndex)] = !currentInvoiced;
            await CloudDB.updateDoc('dossiers', docId, { dossier_json: JSON.stringify(dJson) });
            trackingData.value = dJson.tracking;
            showToast(`Maand ${monthIndex + 1} status bijgewerkt!`, 'success');
          }
        } catch (e) {
          alert('Fout bij aanpassen facturatie in cloud');
        }
        return;
      }

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(trackingCustomer.value)}/${encodeURIComponent(trackingDepartment.value)}/${encodeURIComponent(trackingContract.value)}/tracking/invoicing/toggle`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify({

            month_index: monthIndex,

            invoiced: !currentInvoiced

          })

        });

        const result = await res.json();

        if (res.ok) {

          trackingData.value = result.tracking;

          trackingPnl.value = result.pnl || (result.tracking && result.tracking.pnl_summary) || {};

          showToast(`Maand ${monthIndex + 1} status bijgewerkt!`, 'success');

        } else {

          alert(result.error || 'Fout bij wijzigen facturatiestatus');

        }

      } catch (e) {

        console.error(e);

        alert('Netwerkfout bij aanpassen facturatie');

      }

    };

    // Extra Orders Buiten Fee

    const openAddOutOfFeeModal = () => {

      newOutOfFeeForm.value = {

        date: new Date().toISOString().substring(0, 10),

        order_nr: '',

        client_ref: '',

        description: '',

        sales_amount: 0,

        purchase_amount: 0,

        reason: ''

      };

      showAddOutOfFeeModal.value = true;

    };

    const submitAddOutOfFeeOrder = async () => {

      if (!newOutOfFeeForm.value.order_nr || !newOutOfFeeForm.value.description) {

        alert('Vul ordernummer en omschrijving in.');

        return;

      }

      if (isCloudMode) {
        try {
          const docId = CloudDB.makeDocId(trackingCustomer.value, trackingDepartment.value, trackingContract.value);
          const docData = await CloudDB.getDoc('dossiers', docId);
          if (docData) {
            let dJson = docData.dossier_json ? JSON.parse(docData.dossier_json) : docData;
            dJson.tracking = dJson.tracking || {};
            dJson.tracking.out_of_fee_orders = dJson.tracking.out_of_fee_orders || [];
            dJson.tracking.out_of_fee_orders.push({
              id: 'oof_' + Date.now(),
              ...newOutOfFeeForm.value
            });
            await CloudDB.updateDoc('dossiers', docId, { dossier_json: JSON.stringify(dJson) });
            trackingData.value = dJson.tracking;
            showAddOutOfFeeModal.value = false;
            showToast('Extra bestelling buiten fee toegevoegd!', 'success');
          }
        } catch (e) {
          alert('Fout bij opslaan order buiten fee in cloud');
        }
        return;
      }

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(trackingCustomer.value)}/${encodeURIComponent(trackingDepartment.value)}/${encodeURIComponent(trackingContract.value)}/tracking/out-of-fee`, {

          method: 'POST',

          headers: { 'Content-Type': 'application/json' },

          body: JSON.stringify(newOutOfFeeForm.value)

        });

        const result = await res.json();

        if (res.ok) {

          trackingData.value = result.tracking;

          trackingPnl.value = result.pnl || (result.tracking && result.tracking.pnl_summary) || {};

          showAddOutOfFeeModal.value = false;

          showToast('Extra bestelling buiten fee toegevoegd!', 'success');

        } else {

          alert(result.error || 'Fout bij opslaan order buiten fee');

        }

      } catch (e) {

        console.error(e);

        alert('Netwerkfout bij opslaan order buiten fee');

      }

    };

    const deleteOutOfFeeOrder = async (itemId) => {

      if (!confirm('Weet u zeker dat u deze order buiten fee wilt verwijderen?')) return;

      if (isCloudMode) {
        try {
          const docId = CloudDB.makeDocId(trackingCustomer.value, trackingDepartment.value, trackingContract.value);
          const docData = await CloudDB.getDoc('dossiers', docId);
          if (docData) {
            let dJson = docData.dossier_json ? JSON.parse(docData.dossier_json) : docData;
            dJson.tracking = dJson.tracking || {};
            dJson.tracking.out_of_fee_orders = (dJson.tracking.out_of_fee_orders || []).filter(x => x.id !== itemId);
            await CloudDB.updateDoc('dossiers', docId, { dossier_json: JSON.stringify(dJson) });
            trackingData.value = dJson.tracking;
            showToast('Order buiten fee verwijderd.', 'info');
          }
        } catch (e) {
          alert('Fout bij verwijderen order in cloud');
        }
        return;
      }

      try {

        const res = await fetch(`/api/contract/${encodeURIComponent(trackingCustomer.value)}/${encodeURIComponent(trackingDepartment.value)}/${encodeURIComponent(trackingContract.value)}/tracking/out-of-fee/${encodeURIComponent(itemId)}`, {

          method: 'DELETE'

        });

        const result = await res.json();

        if (res.ok) {

          trackingData.value = result.tracking;

          trackingPnl.value = result.pnl || (result.tracking && result.tracking.pnl_summary) || {};

          showToast('Order buiten fee verwijderd.', 'info');

        } else {

          alert(result.error || 'Fout bij verwijderen order');

        }

      } catch (e) {

        console.error(e);

        alert('Netwerkfout bij verwijderen order');

      }

    };

    // Excel Export van Tracking

    const exportTrackingExcel = () => {

      if (!trackingCustomer.value || !trackingDepartment.value || !trackingContract.value) return;

      window.location.href = `/api/contract/${encodeURIComponent(trackingCustomer.value)}/${encodeURIComponent(trackingDepartment.value)}/${encodeURIComponent(trackingContract.value)}/tracking/export/excel`;

    };

    // =========================================================================

    // START-UP ORDER MODULE STATE & LOGIC

    // =========================================================================

    const showStartupOrderModal = ref(false);
    const startupOrderLoading = ref(false);
    const startupOrderSaving = ref(false);
    const startupOrderLastSaved = ref('');
    const startupOrderContract = ref({ customer: '', department: '', contract_name: '', is_active: false });
    const startupOrderMonths = ref(3);
    const startupOrderIncludeHardware = ref(true);
    const startupOrderItems = ref([]);
    const startupOrderCustomConfig = ref({ manual_items: [], qty_overrides: {}, removed_keys: [] });
    const showAddStartupItemModal = ref(false);
    const addStartupItemTab = ref('pricelist'); // 'pricelist' | 'custom'
    const startupPricelistSearch = ref('');
    const startupPricelistCatFilter = ref('all'); // 'all' | 'hardware' | 'lubricants' | 'cleaners' | 'other'
    const newStartupItemForm = ref({
      product: '',
      article_nr: '',
      category: 'Hardware / Gereedschap',
      packaging: '1 stuk',
      qty: 1,
      net_unit_price: 0,
      purchase_unit: 0,
      item_type: 'Hardware',
      notes: ''
    });

    const _classifyStartupItemType = (categoryStr, itemName = '') => {
      const s = `${categoryStr || ''} ${itemName || ''}`.toLowerCase();
      if (s.includes('hardware') || s.includes('gereedschap') || s.includes('tool') || s.includes('pomp') || s.includes('pump') || s.includes('vetspuit') || s.includes('gun') || s.includes('accessories') || s.includes('toebehoren') || s.includes('equipment')) {
        return 'Hardware';
      }
      if (s.includes('cleaner') || s.includes('reinig') || s.includes('ontvet') || s.includes('degreaser')) {
        return 'Reiniger';
      }
      if (s.includes('smeermiddel') || s.includes('grease') || s.includes('vet') || s.includes('olie') || s.includes('oil') || s.includes('lube') || s.includes('aerosol') || s.includes('fin ') || s.includes('food ') || s.includes('micpol')) {
        return 'Smeermiddel';
      }
      return 'Handmatig';
    };

    const _getStartupItemKey = (it) => {
      const art = String(it?.article_nr || '').trim();
      if (art && art !== '-') return `art:${art}`;
      const prod = String(it?.product || it?.product_name || it?.description || '').trim().toLowerCase();
      const pack = String(it?.packaging || '').trim().toLowerCase();
      return `prod:${prod}|${pack}`;
    };

    const _normalizeStartupItem = (it) => {
      const qty = Math.max(1, parseInt(it?.qty, 10) || 1);
      const netPrice = parseFloat(it?.net_unit_price) || 0;
      const purchPrice = parseFloat(it?.purchase_unit) || 0;
      const prodName = it?.product || it?.product_name || it?.description || '';
      const desc = it?.description || prodName;
      const lineTotal = Math.round(qty * netPrice * 100) / 100;
      const totalPurch = Math.round(qty * purchPrice * 100) / 100;
      return {
        ...it,
        product: prodName,
        product_name: prodName,
        description: desc,
        article_nr: it?.article_nr || '-',
        category: it?.category || 'Overig',
        packaging: it?.packaging || 'stuks',
        qty,
        net_unit_price: netPrice,
        purchase_unit: purchPrice,
        line_total: lineTotal,
        total_sales: lineTotal,
        total_purchase: totalPurch
      };
    };

    const filteredStartupPricelist = computed(() => {
      const items = priceListItems.value || [];
      const q = (startupPricelistSearch.value || '').trim().toLowerCase();
      const cf = startupPricelistCatFilter.value || 'all';
      const out = [];
      for (const it of items) {
        const name = String(it.article_name || it.product_name || it.description || '').toLowerCase();
        const art = String(it.article_nr || '').toLowerCase();
        const cat = String(it.category || it.product_group || '').toLowerCase();
        const pack = String(it.packaging || '').toLowerCase();
        if (q && !name.includes(q) && !art.includes(q) && !cat.includes(q) && !pack.includes(q)) continue;
        if (cf !== 'all') {
          const t = _classifyStartupItemType(cat, name);
          if (cf === 'hardware' && t !== 'Hardware') continue;
          if (cf === 'lubricants' && t !== 'Smeermiddel') continue;
          if (cf === 'cleaners' && t !== 'Reiniger') continue;
          if (cf === 'other' && (t === 'Hardware' || t === 'Smeermiddel' || t === 'Reiniger')) continue;
        }
        out.push(it);
        if (out.length >= 60) break;
      }
      return out;
    });

    const startupOrderSummary = computed(() => {
      let totalItems = startupOrderItems.value.length;
      let totalUnits = 0;
      let totalSales = 0;
      let totalPurchase = 0;
      for (const it of startupOrderItems.value) {
        const q = parseFloat(it.qty) || 0;
        const s = parseFloat(it.net_unit_price) || 0;
        const p = parseFloat(it.purchase_unit) || 0;
        totalUnits += q;
        totalSales += q * s;
        totalPurchase += q * p;
      }
      const marginEur = totalSales - totalPurchase;
      const marginPct = totalSales > 0 ? (marginEur / totalSales) * 100 : 0;
      return {
        total_items: totalItems,
        total_units: Math.round(totalUnits),
        total_sales: Math.round(totalSales * 100) / 100,
        total_purchase: Math.round(totalPurchase * 100) / 100,
        margin_eur: Math.round(marginEur * 100) / 100,
        margin_pct: Math.round(marginPct * 10) / 10
      };
    });

    const _applyCustomConfigToOrderItems = (baseItems, customCfg) => {
      const cfg = customCfg || { manual_items: [], qty_overrides: {}, removed_keys: [] };
      const removedSet = new Set(cfg.removed_keys || []);
      const overrides = cfg.qty_overrides || {};
      const result = [];
      for (const raw of (baseItems || [])) {
        const item = _normalizeStartupItem(raw);
        const key = _getStartupItemKey(item);
        if (removedSet.has(key)) continue;
        if (overrides[key] !== undefined && overrides[key] !== null) {
          item.qty = Math.max(1, parseInt(overrides[key], 10) || 1);
          item.line_total = Math.round(item.qty * item.net_unit_price * 100) / 100;
          item.total_sales = item.line_total;
          item.total_purchase = Math.round(item.qty * item.purchase_unit * 100) / 100;
        }
        result.push({ ...item, is_manual: false });
      }
      for (const mRaw of (cfg.manual_items || [])) {
        result.push({ ..._normalizeStartupItem(mRaw), is_manual: true });
      }
      return result;
    };

    const saveStartupOrderToDossier = async (silent = true) => {
      if (!startupOrderContract.value.customer || !startupOrderContract.value.contract_name) return;
      startupOrderSaving.value = true;
      const payload = {
        months: startupOrderMonths.value,
        include_hardware: startupOrderIncludeHardware.value,
        manual_items: (startupOrderCustomConfig.value.manual_items || []).map(it => _normalizeStartupItem(it)),
        qty_overrides: startupOrderCustomConfig.value.qty_overrides || {},
        removed_keys: startupOrderCustomConfig.value.removed_keys || []
      };
      try {
        if (isCloudMode) {
          const docId = `${startupOrderContract.value.customer}__${startupOrderContract.value.department}__${startupOrderContract.value.contract_name}`.replace(/[\/\s]/g, '_');
          const docData = await CloudDB.getDoc('dossiers', docId);
          if (docData) {
            let dJson = {};
            if (docData.dossier_json) {
              try { dJson = JSON.parse(docData.dossier_json); } catch (e) { dJson = docData; }
            } else {
              dJson = docData;
            }
            dJson.startup_order_custom = { ...payload, updated_at: new Date().toISOString() };
            await CloudDB.updateDoc('dossiers', docId, { dossier_json: JSON.stringify(dJson) });
            startupOrderLastSaved.value = new Date().toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
          }
        } else {
          const cust = encodeURIComponent(startupOrderContract.value.customer);
          const dept = encodeURIComponent(startupOrderContract.value.department || '-');
          const con = encodeURIComponent(startupOrderContract.value.contract_name);
          const res = await fetch(`/api/contract/${cust}/${dept}/${con}/startup-order/save`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          });
          if (res.ok) {
            startupOrderLastSaved.value = new Date().toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
          } else if (!silent) {
            alert('Fout bij opslaan van Start-up Order in het contractdossier.');
          }
        }
        if (!silent) {
          alert('Start-up Order aanpassingen opgeslagen in het contractdossier.');
        }
      } catch (err) {
        console.error('Fout bij opslaan start-up order:', err);
        if (!silent) alert('Fout bij opslaan van Start-up Order: ' + err.message);
      } finally {
        startupOrderSaving.value = false;
      }
    };

    const openStartupOrderModal = async (customer, department, contract_name, contractObj = null) => {
      startupOrderContract.value = {
        customer,
        department,
        contract_name,
        is_active: !!(contractObj && (contractObj.is_active || contractObj.status === 'Actief'))
      };
      startupOrderMonths.value = 3;
      startupOrderIncludeHardware.value = true;
      startupOrderLastSaved.value = '';
      showStartupOrderModal.value = true;
      await fetchStartupOrder(true);
    };

    const fetchStartupOrder = async (applySavedPrefs = false) => {
      if (!startupOrderContract.value.customer || !startupOrderContract.value.contract_name) return;
      startupOrderLoading.value = true;
      if (isCloudMode) {
        try {
          const docId = `${startupOrderContract.value.customer}__${startupOrderContract.value.department}__${startupOrderContract.value.contract_name}`.replace(/[\/\s]/g, '_');
          const docData = await CloudDB.getDoc('dossiers', docId);
          if (docData) {
            let dJson = {};
            if (docData.dossier_json) {
              try { dJson = JSON.parse(docData.dossier_json); } catch (e) { dJson = docData; }
            } else {
              dJson = docData;
            }
            const savedCfg = dJson.startup_order_custom || {};
            if (applySavedPrefs && savedCfg.months) {
              startupOrderMonths.value = parseInt(savedCfg.months, 10) || 3;
            }
            if (applySavedPrefs && savedCfg.include_hardware !== undefined) {
              startupOrderIncludeHardware.value = !!savedCfg.include_hardware;
            }
            startupOrderCustomConfig.value = {
              manual_items: Array.isArray(savedCfg.manual_items) ? savedCfg.manual_items : [],
              qty_overrides: savedCfg.qty_overrides || {},
              removed_keys: Array.isArray(savedCfg.removed_keys) ? savedCfg.removed_keys : []
            };
            const ilac = dJson.ilac_calculation || {};
            const agg = ilac.aggregated_products || [];
            const durationYears = dJson.settings?.duration_years || 3;
            const fraction = (startupOrderMonths.value || 3) / 12.0;
            const items = [];
            for (const p of agg) {
              const totalPacks = p.packages_needed || p.units_needed || 1;
              const annualPacks = totalPacks / durationYears;
              const stoQty = Math.max(1, Math.ceil(annualPacks * fraction));
              const price = parseFloat(p.net_unit_price || p.price_per_unit || p.base_unit_price || 0);
              const cost = parseFloat(p.cost_price || p.purchase_unit || (price * 0.45));
              const prodName = p.product_name || p.product || p.article_name || '';
              items.push({
                item_type: (p.category && p.category.toLowerCase().includes('cleaner')) ? 'Reiniger' : 'Smeermiddel',
                article_nr: p.article_nr || '-',
                product: prodName,
                product_name: prodName,
                description: p.packaging ? `${prodName} (${p.packaging})` : prodName,
                category: p.category || 'Smeermiddelen',
                packaging: p.packaging || 'stuks',
                required_volume_formatted: p.annual_volume_display || p.contract_volume_display || '-',
                qty: stoQty,
                net_unit_price: price,
                purchase_unit: cost,
                notes: 'Gecalculeerd op basis van ILAC opstartbehoefte'
              });
            }
            if (startupOrderIncludeHardware.value) {
              const matGroups = ilac.material_groups || dJson.material_groups || [];
              for (const mg of matGroups) {
                const hwQty = Math.max(1, parseInt(mg.qty || mg.units || 1, 10));
                const hwPrice = parseFloat(mg.net_unit_price || mg.unit_price || mg.price || 0);
                const hwCost = parseFloat(mg.purchase_unit || mg.cost_price || (hwPrice * 0.5));
                const hwName = mg.name || mg.product_name || mg.description || 'Hardware';
                items.push({
                  item_type: 'Hardware',
                  article_nr: mg.article_nr || '-',
                  product: hwName,
                  product_name: hwName,
                  description: hwName,
                  category: mg.category || 'Hardware / Gereedschap',
                  packaging: mg.packaging || '1 stuk',
                  required_volume_formatted: `${hwQty} st`,
                  qty: hwQty,
                  net_unit_price: hwPrice,
                  purchase_unit: hwCost,
                  notes: 'Hardware uit Fase 2 materiaalgroepen'
                });
              }
            }
            startupOrderItems.value = _applyCustomConfigToOrderItems(items, startupOrderCustomConfig.value);
            startupOrderLoading.value = false;
            return;
          } else {
            startupOrderItems.value = [];
            startupOrderLoading.value = false;
            return;
          }
        } catch (err) {
          console.error("Cloud startup order fetch error:", err);
          alert('Fout bij ophalen start-up order: ' + err.message);
          startupOrderLoading.value = false;
          return;
        }
      }
      try {
        const cust = encodeURIComponent(startupOrderContract.value.customer);
        const dept = encodeURIComponent(startupOrderContract.value.department || '-');
        const con = encodeURIComponent(startupOrderContract.value.contract_name);
        const res = await fetch(`/api/contract/${cust}/${dept}/${con}/startup-order?months=${startupOrderMonths.value}&include_hardware=${startupOrderIncludeHardware.value}`);
        if (res.ok) {
          const data = await res.json();
          const savedCfg = data.custom_config || {};
          if (applySavedPrefs && savedCfg.months && savedCfg.months !== startupOrderMonths.value) {
            startupOrderMonths.value = parseInt(savedCfg.months, 10) || 3;
            const res2 = await fetch(`/api/contract/${cust}/${dept}/${con}/startup-order?months=${startupOrderMonths.value}&include_hardware=${startupOrderIncludeHardware.value}`);
            if (res2.ok) {
              const data2 = await res2.json();
              startupOrderCustomConfig.value = {
                manual_items: Array.isArray(savedCfg.manual_items) ? savedCfg.manual_items : [],
                qty_overrides: savedCfg.qty_overrides || {},
                removed_keys: Array.isArray(savedCfg.removed_keys) ? savedCfg.removed_keys : []
              };
              const base2 = (data2.order && data2.order.items) ? data2.order.items : (data2.items || []);
              startupOrderItems.value = _applyCustomConfigToOrderItems(base2, startupOrderCustomConfig.value);
              return;
            }
          }
          startupOrderCustomConfig.value = {
            manual_items: Array.isArray(savedCfg.manual_items) ? savedCfg.manual_items : [],
            qty_overrides: savedCfg.qty_overrides || {},
            removed_keys: Array.isArray(savedCfg.removed_keys) ? savedCfg.removed_keys : []
          };
          const baseItems = (data.order && data.order.items) ? data.order.items : (data.items || []);
          startupOrderItems.value = _applyCustomConfigToOrderItems(baseItems, startupOrderCustomConfig.value);
        } else {
          alert('Fout bij berekenen van start-up order.');
        }
      } catch (err) {
        console.error(err);
        alert('Fout bij berekenen van start-up order: ' + err.message);
      } finally {
        startupOrderLoading.value = false;
      }
    };

    const updateStartupOrderMonths = async (m) => {
      startupOrderMonths.value = m;
      await fetchStartupOrder(false);
      await saveStartupOrderToDossier(true);
    };

    const onStartupItemQtyChange = async (it) => {
      it.qty = Math.max(1, parseInt(it.qty, 10) || 1);
      it.line_total = Math.round(it.qty * (parseFloat(it.net_unit_price) || 0) * 100) / 100;
      it.total_sales = it.line_total;
      it.total_purchase = Math.round(it.qty * (parseFloat(it.purchase_unit) || 0) * 100) / 100;
      if (it.is_manual) {
        startupOrderCustomConfig.value.manual_items = startupOrderItems.value.filter(x => x.is_manual);
      } else {
        const key = _getStartupItemKey(it);
        startupOrderCustomConfig.value.qty_overrides = {
          ...(startupOrderCustomConfig.value.qty_overrides || {}),
          [key]: it.qty
        };
      }
      await saveStartupOrderToDossier(true);
    };

    const removeStartupOrderItem = async (idx) => {
      const target = startupOrderItems.value[idx];
      startupOrderItems.value.splice(idx, 1);
      if (target) {
        if (target.is_manual) {
          startupOrderCustomConfig.value.manual_items = startupOrderItems.value.filter(x => x.is_manual);
        } else {
          const key = _getStartupItemKey(target);
          const removed = new Set(startupOrderCustomConfig.value.removed_keys || []);
          removed.add(key);
          startupOrderCustomConfig.value.removed_keys = Array.from(removed);
        }
        await saveStartupOrderToDossier(true);
      }
    };

    const resetStartupOrderToCalc = async () => {
      if (!confirm('Alle handmatig toegevoegde artikelen en aangepaste aantallen wissen en terugkeren naar de basiscalculatie?')) return;
      startupOrderCustomConfig.value = { manual_items: [], qty_overrides: {}, removed_keys: [] };
      await saveStartupOrderToDossier(true);
      await fetchStartupOrder(false);
    };

    const openAddStartupItemModal = () => {
      addStartupItemTab.value = (priceListItems.value && priceListItems.value.length > 0) ? 'pricelist' : 'custom';
      startupPricelistSearch.value = '';
      startupPricelistCatFilter.value = 'all';
      newStartupItemForm.value = {
        product: '',
        article_nr: '',
        category: 'Hardware / Gereedschap',
        packaging: '1 stuk',
        qty: 1,
        net_unit_price: 0,
        purchase_unit: 0,
        item_type: 'Hardware',
        notes: ''
      };
      showAddStartupItemModal.value = true;
    };

    const selectStartupPricelistItem = (plItem) => {
      if (!plItem) return;
      const basePrice = parseFloat(plItem.base_unit_price ?? plItem.unit_price ?? plItem.price ?? 0) || 0;
      const discPct = parseFloat(dossier.value?.settings?.global_discount_pct || 0) || 0;
      const netPrice = Math.round(basePrice * (1 - discPct / 100) * 100) / 100;
      const purchPrice = parseFloat(plItem.purchase_unit ?? plItem.cost_price ?? (basePrice * 0.45)) || 0;
      const prodName = plItem.article_name || plItem.product_name || plItem.description || '';
      const cat = plItem.category || plItem.product_group || 'Hardware / Gereedschap';
      const detectedType = _classifyStartupItemType(cat, prodName);
      newStartupItemForm.value = {
        product: prodName,
        article_nr: plItem.article_nr || '',
        category: cat,
        packaging: plItem.packaging || '1 stuk',
        qty: Math.max(1, parseInt(newStartupItemForm.value.qty, 10) || 1),
        net_unit_price: netPrice,
        purchase_unit: Math.round(purchPrice * 100) / 100,
        item_type: detectedType,
        notes: 'Toegevoegd uit prijslijst'
      };
    };

    const submitAddStartupItem = async () => {
      if (!newStartupItemForm.value.product) {
        alert('Vul a.u.b. een productnaam of omschrijving in.');
        return;
      }
      const qty = Math.max(1, parseInt(newStartupItemForm.value.qty, 10) || 1);
      const net_unit_price = parseFloat(newStartupItemForm.value.net_unit_price) || 0;
      const purchase_unit = parseFloat(newStartupItemForm.value.purchase_unit) || 0;
      const cat = newStartupItemForm.value.category || 'Overig';
      const itemType = newStartupItemForm.value.item_type || _classifyStartupItemType(cat, newStartupItemForm.value.product);
      const lineTotal = Math.round(qty * net_unit_price * 100) / 100;
      const newItem = {
        item_type: itemType,
        article_nr: newStartupItemForm.value.article_nr || '-',
        product: newStartupItemForm.value.product,
        product_name: newStartupItemForm.value.product,
        description: newStartupItemForm.value.product,
        category: cat,
        packaging: newStartupItemForm.value.packaging || '1 stuk',
        required_volume_formatted: '-',
        qty,
        net_unit_price,
        purchase_unit,
        line_total: lineTotal,
        total_sales: lineTotal,
        total_purchase: Math.round(qty * purchase_unit * 100) / 100,
        notes: newStartupItemForm.value.notes || 'Handmatig toegevoegd',
        is_manual: true
      };
      startupOrderItems.value.push(newItem);
      startupOrderCustomConfig.value.manual_items = [
        ...(startupOrderCustomConfig.value.manual_items || []),
        newItem
      ];
      showAddStartupItemModal.value = false;
      await saveStartupOrderToDossier(true);
    };

    const exportStartupOrderExcel = async () => {
      if (!startupOrderContract.value.customer || !startupOrderContract.value.contract_name) return;
      const normItems = startupOrderItems.value.map(it => _normalizeStartupItem(it));
      if (isCloudMode && typeof XLSX !== 'undefined') {
        try {
          const rows = [
            ['INTERFLON L.A.A.S. - START-UP ORDER'],
            ['Klant', startupOrderContract.value.customer],
            ['Afdeling', startupOrderContract.value.department],
            ['Contract', startupOrderContract.value.contract_name],
            ['Bufferperiode', `${startupOrderMonths.value} Maanden`],
            ['Datum', new Date().toLocaleDateString('nl-NL')],
            [],
            ['#', 'Type', 'Art. Nr', 'Omschrijving / Product', 'Categorie', 'Verpakking', 'Aantal Units', 'Netto Prijs (EUR)', 'Totaal Bedrag (EUR)']
          ];
          normItems.forEach((it, idx) => {
            rows.push([
              idx + 1,
              it.item_type || 'Overig',
              it.article_nr || '-',
              it.description || it.product || '',
              it.category || '',
              it.packaging || 'stuks',
              it.qty || 1,
              it.net_unit_price || 0,
              it.line_total || 0
            ]);
          });
          rows.push([]);
          rows.push(['', '', '', 'TOTAAL EXCL. BTW', '', '', startupOrderSummary.value.total_units, '', startupOrderSummary.value.total_sales]);
          const ws = XLSX.utils.aoa_to_sheet(rows);
          const wb = XLSX.utils.book_new();
          XLSX.utils.book_append_sheet(wb, ws, 'Start-up Order');
          XLSX.writeFile(wb, `Startup_Order_${startupOrderContract.value.customer}_${startupOrderContract.value.contract_name}.xlsx`.replace(/\s+/g, '_'));
          return;
        } catch (e) {
          console.error("Client Excel export error:", e);
        }
      }
      try {
        const cust = encodeURIComponent(startupOrderContract.value.customer);
        const dept = encodeURIComponent(startupOrderContract.value.department || '-');
        const con = encodeURIComponent(startupOrderContract.value.contract_name);
        const payload = {
          customer: startupOrderContract.value.customer,
          department: startupOrderContract.value.department,
          contract_name: startupOrderContract.value.contract_name,
          months: startupOrderMonths.value,
          include_hardware: startupOrderIncludeHardware.value,
          items: normItems,
          summary: startupOrderSummary.value
        };
        const res = await fetch(`/api/contract/${cust}/${dept}/${con}/startup-order/export/excel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        if (res.ok) {
          const blob = await res.blob();
          const url = window.URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `Startup_Order_${startupOrderContract.value.customer}_${startupOrderContract.value.contract_name}.xlsx`.replace(/\s+/g, '_');
          document.body.appendChild(a);
          a.click();
          a.remove();
          window.URL.revokeObjectURL(url);
        } else {
          alert('Fout bij exporteren naar Excel.');
        }
      } catch (err) {
        console.error('Fout bij exporteren Excel:', err);
        alert('Fout bij exporteren naar Excel.');
      }
    };

    const _triggerClientStartupOrderPdfPrint = () => {
      printMode.value = 'startup_order';
      nextTick(() => {
        const restoreMode = () => {
          printMode.value = 'proposal';
          window.removeEventListener('afterprint', restoreMode);
        };
        window.addEventListener('afterprint', restoreMode);
        setTimeout(() => {
          window.print();
          setTimeout(() => {
            if (printMode.value === 'startup_order') {
              printMode.value = 'proposal';
            }
          }, 1500);
        }, 200);
      });
    };

    const exportStartupOrderPdf = async () => {
      if (!startupOrderContract.value.customer || !startupOrderContract.value.contract_name) return;
      if (isCloudMode) {
        _triggerClientStartupOrderPdfPrint();
        return;
      }
      const normItems = startupOrderItems.value.map(it => _normalizeStartupItem(it));
      try {
        const cust = encodeURIComponent(startupOrderContract.value.customer);
        const dept = encodeURIComponent(startupOrderContract.value.department || '-');
        const con = encodeURIComponent(startupOrderContract.value.contract_name);
        const payload = {
          customer: startupOrderContract.value.customer,
          department: startupOrderContract.value.department,
          contract_name: startupOrderContract.value.contract_name,
          months: startupOrderMonths.value,
          include_hardware: startupOrderIncludeHardware.value,
          items: normItems,
          summary: startupOrderSummary.value
        };
        const res = await fetch(`/api/contract/${cust}/${dept}/${con}/startup-order/export/pdf`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        if (res.ok) {
          const blob = await res.blob();
          const url = window.URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `Startup_Order_${startupOrderContract.value.customer}_${startupOrderContract.value.contract_name}.pdf`.replace(/\s+/g, '_');
          document.body.appendChild(a);
          a.click();
          a.remove();
          window.URL.revokeObjectURL(url);
        } else {
          _triggerClientStartupOrderPdfPrint();
        }
      } catch (err) {
        console.error('Fout bij exporteren PDF, fallback naar browser print:', err);
        _triggerClientStartupOrderPdfPrint();
      }
    };

    const applyStartupOrderToDeliveries = async () => {
      if (!startupOrderContract.value.customer || !startupOrderContract.value.contract_name) return;
      if (!confirm(`Wilt u deze ${startupOrderItems.value.length} start-up order artikelen registreren als initiële levering in het Dashboard?`)) {
        return;
      }
      if (isCloudMode) {
        try {
          const docId = `${startupOrderContract.value.customer}__${startupOrderContract.value.department}__${startupOrderContract.value.contract_name}`.replace(/[\/\s]/g, '_');
          const docData = await CloudDB.getDoc('dossiers', docId);
          if (docData) {
            let dJson = {};
            if (docData.dossier_json) {
              try { dJson = JSON.parse(docData.dossier_json); } catch (e) { dJson = docData; }
            } else {
              dJson = docData;
            }
            dJson.tracking = dJson.tracking || { deliveries: [] };
            dJson.tracking.deliveries = dJson.tracking.deliveries || [];
            const today = new Date().toISOString().substring(0, 10);
            startupOrderItems.value.forEach((it, idx) => {
              dJson.tracking.deliveries.push({
                id: 'sto_' + Date.now() + '_' + idx,
                date: today,
                item_type: it.item_type || 'Smeermiddel',
                article_nr: it.article_nr || '',
                product_pack: it.product || it.description || '',
                category: it.category || 'Smeermiddelen',
                qty: parseInt(it.qty || 1, 10),
                net_unit_price: parseFloat(it.net_unit_price || 0),
                purchase_unit: parseFloat(it.purchase_unit || 0),
                notes: `Start-up order buffer (${startupOrderMonths.value} mnd)`
              });
            });
            await CloudDB.updateDoc('dossiers', docId, { dossier_json: JSON.stringify(dJson) });
            alert(`${startupOrderItems.value.length} artikelen succesvol overgenomen als levering in het Dashboard!`);
            showStartupOrderModal.value = false;
            if (currentView.value === 'project_tracking' && trackingContract.value === startupOrderContract.value.contract_name) {
              await refreshTracking();
            }
          }
        } catch (e) {
          console.error("Cloud apply startup order error:", e);
          alert('Fout bij overnemen naar leveringen: ' + e.message);
        }
        return;
      }
      try {
        const cust = encodeURIComponent(startupOrderContract.value.customer);
        const dept = encodeURIComponent(startupOrderContract.value.department);
        const con = encodeURIComponent(startupOrderContract.value.contract_name);
        const res = await fetch(`/api/contract/${cust}/${dept}/${con}/startup-order/apply-to-deliveries`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: startupOrderItems.value,
            months: startupOrderMonths.value
          })
        });
        if (res.ok) {
          const data = await res.json();
          alert(`${data.added_count} artikelen succesvol overgenomen als levering in het Dashboard!`);
          showStartupOrderModal.value = false;
          if (currentView.value === 'project_tracking' && trackingContract.value === startupOrderContract.value.contract_name) {
            await refreshTracking();
          }
        } else {
          alert('Fout bij overnemen naar leveringen in Dashboard.');
        }
      } catch (err) {
        console.error('Fout bij applyStartupOrderToDeliveries:', err);
        alert('Fout bij overnemen naar leveringen.');
      }
    };

    const initialDataLoaded = ref(false);
    const loadInitialAppData = async () => {
      if (initialDataLoaded.value) return;
      try {
        await Promise.all([
          fetchHierarchy(),
          fetchGlobalPriceList(),
          fetchStandardPackages(),
          fetchSuiteSettings(),
          fetchArchive()
        ]);
        initialDataLoaded.value = true;
      } catch (err) {
        console.error('Error loading initial app data:', err);
      }
    };

    onMounted(async () => {
      const storedAuth = sessionStorage.getItem('laas_authenticated') || localStorage.getItem('laas_authenticated');
      if (storedAuth === 'true') {
        isAuthenticated.value = true;
        isUnlocked.value = true;
        await loadInitialAppData();
      }
    });

    return {

      // Authentication Gate
      isAuthenticated,
      loginPassword,
      showLoginPassword,
      loginError,
      loginErrorMessage,
      loginLoading,
      rememberMe,
      loginApp,
      logoutApp,

      // Project Opvolging & P&L Tracking

      activeTrackingTab,

      selectedComparisonYear,

      productsComparisonSearch,

      productsComparisonStatusFilter,

      productsComparisonCards,

      comparisonTotals,

      activeHoursSubtab,

      trackingCustomer,

      trackingDepartment,

      trackingContract,

      trackingData,

      trackingPnl,

      loadingTracking,

      openProjectTracking,

      refreshTracking,

      handleOpenLockedContract,

      showAcceptContractModal,

      acceptingContract,

      acceptForm,

      openAcceptContractModal,

      submitAcceptContract,

      showUnlockCalcModal,

      unlockingCalc,

      unlockPassword,

      unlockAgreed,

      unlockNote,

      unlockTarget,

      submitUnlockCalculation,

      showAddDeliveryModal,

      newDeliveryForm,

      openAddDeliveryModal,

      submitAddDelivery,

      deleteDelivery,

      showAddHoursModal,

      newHoursForm,

      openAddHoursModal,

      submitAddHours,

      deleteHours,

      toggleInvoiceMonth,

      showAddOutOfFeeModal,

      newOutOfFeeForm,

      openAddOutOfFeeModal,

      submitAddOutOfFeeOrder,

      deleteOutOfFeeOrder,

      exportTrackingExcel,

      // Start-up Order Module

      showStartupOrderModal,
      startupOrderSaving,
      startupOrderLastSaved,
      addStartupItemTab,
      startupPricelistSearch,
      startupPricelistCatFilter,
      filteredStartupPricelist,
      selectStartupPricelistItem,
      saveStartupOrderToDossier,
      onStartupItemQtyChange,
      resetStartupOrderToCalc,

      startupOrderLoading,

      startupOrderContract,

      startupOrderMonths,

      startupOrderIncludeHardware,

      startupOrderItems,

      startupOrderSummary,

      showAddStartupItemModal,

      newStartupItemForm,

      openStartupOrderModal,

      fetchStartupOrder,

      updateStartupOrderMonths,

      removeStartupOrderItem,

      openAddStartupItemModal,

      submitAddStartupItem,

      exportStartupOrderExcel,

      exportStartupOrderPdf,

      applyStartupOrderToDeliveries,

      // Portal & Hierarchy

      currentView,

      activePortalTab,

      hierarchy,

      customerMeta,

      archiveData,

      toastMessage,

      portalSearchQuery,

      expandedCustomers,

      filteredCustomersList,

      getCustomerContractCount,

      toggleCustomerExpand,

      isCustomerExpanded,

      expandAllCustomers,

      collapseAllCustomers,

      uploadCustomerLogo,

      uploadingLogo,

      // Selected Contract & Phase Navigation

      selectedCustomer,

      selectedDepartment,

      selectedContract,

      dossier,

      loadingDossier,

      activePhase,

      openContract,

      backToPortal,

      formatNum,

      formatCurrency,

      // Security

      isUnlocked,

      showPasswordModal,

      inputPassword,

      passwordError,

      unlockSystem,

      lockSystem,

      // Creation Modals

      showCreateCustomerModal,

      newCustomerName,

      openCreateCustomer,

      submitCreateCustomer,

      showCreateDeptModal,

      newDeptCustomer,

      newDeptName,

      openCreateDept,

      submitCreateDept,

      showCreateContractModal,

      newContractCustomer,

      newContractDept,

      newContractName,

      openCreateContract,

      submitCreateContract,

      // Archive & Delete

      archiveContract,

      archiveDepartment,

      archiveCustomer,

      restoreArchivedItem,

      showDeleteConfirmModal,

      deleteTarget,

      deletingItem,

      confirmPermanentDelete,

      executePermanentDelete,

      // Clear Calculation

      showClearCalcModal,

      clearingCalc,

      confirmClearCalculation,

      // Rename

      showRenameModal,

      renameTarget,

      renamingItem,

      renameError,

      openRenameModal,

      executeRename,

      // Fase 1 State & Controls

      activeFase1Tab,

      calcYears,

      uploadingILAC,

      uploadingPriceList,

      savingCalc,

      hasPriceList,

      priceListBtnText,

      onILACFileChange,

      changeContractYears,

      onPriceListFileChange,

      overrideProductPackaging,
      isProductIncomplete,
      showManualProductModal,
      editingManualProduct,
      manualProductForm,
      openManualProductEditModal,
      closeManualProductModal,
      saveManualProductOverride,

      updateItemDiscount,

      // Filters

      pointsSearch,

      pointsDeptFilter,

      filteredILACPoints,

      uniqueDepartments,

      priceSearch,

      priceCategoryFilter,

      filteredPriceListItems,

      uniquePriceCategories,

      // Aggregates & Summary

      ilacPoints,

      priceListItems,

      aggregatedProducts,

      manualItems,

      calculationSummary,

      // Custom Articles (Pricelist)

      showAddCustomArticleModal,

      customArticleForm,

      submitCustomArticle,

      // Fase 2: Materials & Hardware (Meervoudige Categoriekaarten)

      materialGroups,

      activeMaterialGroupId,

      availableMaterialCategories,

      addMaterialGroup,

      renameMaterialGroup,

      deleteMaterialGroup,

      showAddMaterialModal,

      // Versiebeheer & Fase 3

      showVersionModal,

      versionForm,

      savingVersion,

      selectedProposalVersion,

      openSaveVersionModal,

      submitSaveVersion,

      restoreVersionToActive,

      // Fase 3: Voorstel & Waardepropositie

      proposalData,

      maatpakToggles,

      isGroupToggled,

      toggleMaatpakModule,

      maatpakTweeluik,

      scopeByLocation,

      editSectionModal,

      showMetadataModal,

      openEditSectionModal,

      saveSectionContent,

      saveProposalConfig,

      // Doorsmeer-module (Fase 2)
      doorsmerenItems,
      updateDoorsmerenItem,
      updateDoorsmerenHours,
      resetDoorsmerenHours,
      saveDoorsmeren,

      // WYSIWYG & PDF Uitsluitingen
      wysiwygEditor,
      formatWysiwyg,
      insertWysiwygTag,
      onWysiwygInput,
      renderSectionContent,
      isSectionExcluded,
      toggleSectionExclusion,
      isContractSpecificSection,

      // Standaard Pakketten & Tools Checklist & Toeslagen

      // Globale Prijslijst & Suite Instellingen

      globalPriceList,

      uploadingGlobalPriceList,

      fetchGlobalPriceList,

      globalPlFileInput,

      triggerGlobalPriceListUpload,

      onGlobalPriceListFileChange,

      showSuiteSettingsModal,

      suiteSettingsTab,

      suiteSettings,

      showStaffelModal,

      selectedStaffelItem,

      openStaffelModal,

      closeStaffelModal,

      globalPlSearch,

      globalPlCategory,

      globalPlPage,

      globalPlPerPage,

      globalPriceListCategories,

      filteredGlobalPriceList,

      paginatedGlobalPriceList,

      totalGlobalPlPages,

      setGlobalPlPage,

      availableIndexCategories,

      toggleIndexCategory,

      selectAllIndexCategories,

      selectProductsIndexCategories,

      selectLaborIndexCategories,

      toggleSuiteIndexCategory,

      selectAllSuiteIndexCategories,

      selectProductsSuiteIndexCategories,

      deleteSuiteIndexationEntry,

      toggleSuiteSurchargeCategory,

      selectOilGreaseSuiteSurchargeCategories,

      selectAllSuiteSurchargeCategories,

      clearSuiteSurchargeCategories,

      savingSuiteSettings,

      openSuiteSettingsModal,

      saveSuiteSettings,

      standardPackages,

      loadingPackages,

      editingPackageId,

      editingPackageName,

      editingPackageDescription,

      startEditingPackage,

      cancelEditingPackage,

      savePackageInfo,

      showNewPackageModal,

      newPackageForm,

      activePackageIdForNewItem,

      newItemForm,

      createStandardPackage,

      deleteStandardPackage,

      onPricelistArticleSelect,

      addItemToPackage,

      removeItemFromPackage,

      saveAllStandardPackages,

      previewCompoundedFee,

      deleteIndexationEntry,

      activeVersionSnapshot,

      proposalMaterialGroups,

      showApplyPackageModal,

      selectedPackageId,

      packageInsertMode,

      packageTargetGroup,

      applyingPackage,

      openApplyPackageModal,

      submitApplyPackage,

      fetchStandardPackages,

      detectedTools,

      addingTool,

      toolTargetCardMap,

      addToolToContractCard,

      getToolBadgeColor,

      indexationForm,

      surchargeForm,

      initContractSettingsForms,

      submitIndexationUpdate,

      submitSurchargeUpdate,

      printProposal,
      printMode,
      showCalcPrintModal,
      calcPrintIncludePoints,
      openCalcPrintModal,
      closeCalcPrintModal,
      executeCalcPrint,
      PROPOSAL_SECTION_DEFS,
      saveProposalTextsAsGlobalTemplate,
      applyGlobalTemplateToProposal,
      resetSuiteProposalTemplate,

      materialMode,

      materialPricelistSearch,

      selectedPricelistItem,

      materialForm,

      filteredPriceListForMaterial,

      selectPriceListItemForMaterial,

      openAddMaterialModal,

      submitManualMaterial,

      deleteManualMaterial,

      // Fase 2: Work Hours & Proposal

      workHoursForm,

      savingWorkHours,

      saveFase2WorkHours,

      proposalSummary,

      // Calculation Settings Modal (Tandwiel)

      showCalcSettingsModal,

      savingCalcSettings,

      calcSettingsTab,

      calcSettingsForm,

      settingsPreview,

      openCalcSettingsModal,

      updateTravelFromKm,

      resetCalcSettingsToDefaults,

      saveCalcSettings,

      // New features: Categories, Discounts, Manual Units, Staffel & Tool Checklist

      standardCategoriesList,

      toolChecklist,

      filteredDetectedTools,

      completedToolsCount,

      updatingUnits,

      updateProductUnits,

      roundProductUnits,

      resetProductUnits,

      applyManualTier,

      resetManualTier,

      // Renewal Concept

      renewalForm,

      generatingRenewal,

      renewalTasks,

      generateRenewalConcept,

      toggleRenewalTask

    };

  }

});

app.mount('#app');