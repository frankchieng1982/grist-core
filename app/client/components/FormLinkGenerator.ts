import { GristDoc } from "app/client/components/GristDoc";
import { ViewSectionRec } from "app/client/models/entities/ViewSectionRec";
import { urlState } from "app/client/models/gristUrlState";
import { CellValue } from "app/plugin/GristData";
import { makeT } from "app/client/lib/localization";

const t = makeT("FormLinkGenerator");

export const URL_PARAM_HIDE_SUFFIX = "__hide";
export const URL_PARAM_LOCK_SUFFIX = "__lock";

export enum FieldPrefillMode {
  EDITABLE = "editable",
  HIDDEN = "hidden",
  LOCKED = "locked",
}

export interface FormWithPrefill {
  formSection: ViewSectionRec;
  formTitle: string;
  shareKey: string;
  vsId: number;
  prefillFields: PrefillFieldInfo[];
}

export interface PrefillFieldInfo {
  colId: string;
  label: string;
  type: string;
  canAcceptFromUrl: boolean;
  isHidden: boolean;
  currentValue: CellValue;
  displayValue: string | null;
  isReference: boolean;
}

export interface GeneratedFormLink {
  formTitle: string;
  url: string;
  prefillFields: { colId: string; value: string | null; mode: FieldPrefillMode }[];
}

export class FormLinkGenerator {
  private _gristDoc: GristDoc;

  constructor(gristDoc: GristDoc) {
    this._gristDoc = gristDoc;
  }

  public async getPublishedForms(): Promise<FormWithPrefill[]> {
    const docModel = this._gristDoc.docModel;
    const allViewSections = docModel.viewSections.all();

    const forms: FormWithPrefill[] = [];

    for (const vs of allViewSections) {
      if (vs.widgetType() !== "form") {
        continue;
      }

      const view = vs.view();
      const page = view.page();

      if (!page) {
        continue;
      }

      const pageShare = page.share.peek();
      if (!pageShare) {
        continue;
      }

      const pagePublish = pageShare.optionsObj.prop("publish").peek();
      const sectionPublish = vs.shareOptionsObj.prop("publish").peek();

      if (!pagePublish || !sectionPublish) {
        continue;
      }

      try {
        const remoteShare = await this._gristDoc.docComm.getShare(pageShare.linkId.peek());
        if (!remoteShare) {
          continue;
        }

        const prefillFields = this._getPrefillFields(vs);

        forms.push({
          formSection: vs,
          formTitle: vs.titleDef.peek() || t("Untitled Form"),
          shareKey: remoteShare.key,
          vsId: vs.id.peek(),
          prefillFields,
        });
      } catch (ex) {
        continue;
      }
    }

    return forms;
  }

  private _getPrefillFields(vs: ViewSectionRec): PrefillFieldInfo[] {
    const fields: PrefillFieldInfo[] = [];
    const viewFields = vs.viewFields.peek().all();

    for (const field of viewFields) {
      const column = field.column.peek();
      const colId = column.colId.peek();
      const type = column.type.peek();
      const options = field.optionsObj.peek();
      const isReference = type.startsWith("Ref:") || type === "Ref";

      fields.push({
        colId,
        label: field.label.peek() || column.label.peek() || colId,
        type,
        canAcceptFromUrl: options.formAcceptFromUrl ?? false,
        isHidden: options.formIsHidden ?? false,
        currentValue: null,
        displayValue: null,
        isReference,
      });
    }

    return fields;
  }

  public getCurrentRecordValues(vs: ViewSectionRec, rowId: number): Map<string, { value: CellValue; displayValue: string | null }> {
    const values = new Map<string, { value: CellValue; displayValue: string | null }>();
    const tableModel = this._gristDoc.getTableModelMaybeWithDiff(vs.table().tableId.peek());

    if (!tableModel) {
      return values;
    }

    const viewFields = vs.viewFields.peek().all();

    for (const field of viewFields) {
      const column = field.column.peek();
      const colId = column.colId.peek();
      const type = column.type.peek();

      let value: CellValue = null;
      let displayValue: string | null = null;

      try {
        value = tableModel.tableData.getValue(rowId, colId);

        if (type.startsWith("Ref:") || type === "Ref") {
          displayValue = this._getReferenceDisplayValue(field, value);
        } else if (type.startsWith("RefList:") || type === "RefList") {
          displayValue = this._getReferenceListDisplayValue(field, value);
        } else {
          displayValue = this._formatCellValue(value, type);
        }
      } catch (e) {
        // Ignore errors for individual fields
      }

      values.set(colId, { value, displayValue });
    }

    return values;
  }

  private _getReferenceDisplayValue(field: any, value: CellValue): string | null {
    if (value === null || value === undefined) {
      return null;
    }

    const rowId = typeof value === "number" ? value : Number(value);
    if (isNaN(rowId)) {
      return null;
    }

    try {
      const visibleCol = field.visibleColModel.peek();
      if (!visibleCol) {
        return String(rowId);
      }

      const refTableId = visibleCol.table.peek().tableId.peek();
      const refTableModel = this._gristDoc.getTableModelMaybeWithDiff(refTableId);

      if (!refTableModel) {
        return String(rowId);
      }

      const displayValue = refTableModel.tableData.getValue(rowId, visibleCol.colId.peek());
      return this._formatCellValue(displayValue, visibleCol.type.peek());
    } catch (e) {
      return String(rowId);
    }
  }

  private _getReferenceListDisplayValue(field: any, value: CellValue): string | null {
    if (!Array.isArray(value) || value.length < 2) {
      return null;
    }

    const rowIds = value.slice(1) as number[];
    const displayValues: string[] = [];

    for (const rowId of rowIds) {
      const displayValue = this._getReferenceDisplayValue(field, rowId);
      if (displayValue !== null) {
        displayValues.push(displayValue);
      }
    }

    return displayValues.length > 0 ? displayValues.join(", ") : null;
  }

  private _formatCellValue(value: CellValue, type: string): string | null {
    if (value === null || value === undefined) {
      return null;
    }

    if (typeof value === "string") {
      return value;
    }

    if (typeof value === "number") {
      if (type === "Bool") {
        return value ? t("Yes") : t("No");
      }
      return String(value);
    }

    if (Array.isArray(value)) {
      if (type === "ChoiceList" || type === "RefList") {
        return value.slice(1).map(v => String(v)).join(", ");
      }
      return JSON.stringify(value);
    }

    return String(value);
  }

  public generateFormLink(
    form: FormWithPrefill,
    recordValues: Map<string, { value: CellValue; displayValue: string | null }>,
    selectedFields: { colId: string; mode: FieldPrefillMode }[]
  ): GeneratedFormLink {
    const url = urlState().makeUrl({
      doc: undefined,
      form: {
        shareKey: form.shareKey,
        vsId: form.vsId,
      },
    });

    const urlObj = new URL(url, window.location.origin);
    const prefillFields: { colId: string; value: string | null; mode: FieldPrefillMode }[] = [];

    for (const { colId, mode } of selectedFields) {
      const fieldInfo = form.prefillFields.find(f => f.colId === colId);
      if (!fieldInfo) {
        continue;
      }

      const recordValue = recordValues.get(colId);
      if (!recordValue) {
        continue;
      }

      let urlValue: string | null = null;

      if (fieldInfo.isReference) {
        urlValue = recordValue.displayValue;
      } else if (fieldInfo.type === "ChoiceList" || fieldInfo.type === "RefList") {
        const values = recordValue.displayValue?.split(", ") || [];
        values.forEach(v => {
          urlObj.searchParams.append(colId, v);
        });
        if (mode === FieldPrefillMode.HIDDEN) {
          urlObj.searchParams.set(`${colId}${URL_PARAM_HIDE_SUFFIX}`, "1");
        } else if (mode === FieldPrefillMode.LOCKED) {
          urlObj.searchParams.set(`${colId}${URL_PARAM_LOCK_SUFFIX}`, "1");
        }
        prefillFields.push({ colId, value: recordValue.displayValue, mode });
        continue;
      } else {
        urlValue = recordValue.displayValue;
      }

      if (urlValue !== null) {
        urlObj.searchParams.set(colId, urlValue);
        if (mode === FieldPrefillMode.HIDDEN) {
          urlObj.searchParams.set(`${colId}${URL_PARAM_HIDE_SUFFIX}`, "1");
        } else if (mode === FieldPrefillMode.LOCKED) {
          urlObj.searchParams.set(`${colId}${URL_PARAM_LOCK_SUFFIX}`, "1");
        }
        prefillFields.push({ colId, value: urlValue, mode });
      }
    }

    return {
      formTitle: form.formTitle,
      url: urlObj.toString(),
      prefillFields,
    };
  }
}
