package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

type renderedStatement struct {
	Forward string  `json:"forward"`
	Inverse *string `json:"inverse"`
}

func strPtr(s string) *string {
	return &s
}

func (r *renderer) quoteAs(value, detail string) string {
	return `"` + r.name(value, detail) + `"`
}

func (r *renderer) nonEmptyStorageType(value string) string {
	if strings.TrimSpace(value) == "" || len(value) > 512 || strings.ContainsAny(value, ";\n\r\x00") {
		return r.refuse("mapping", "storage-type")
	}
	return value
}

func (r *renderer) checkSessionVariable(value string) string {
	if len(value) < 3 || len(value) > 63 || !sessionVariablePattern.MatchString(value) {
		return r.refuse("mapping", "rls-session-variable")
	}
	return value
}

func (r *renderer) backfillZeroLiteral(storageType string) string {
	switch storageType {
	case "boolean":
		return "FALSE"
	case "bigint", "smallint", "integer", "real", "numeric", "double precision":
		return "0"
	case "text", "varchar", "json", "jsonb":
		return "''"
	default:
		return r.refuse("render", "backfill-literal")
	}
}

func (r *renderer) reqString(fields map[string]json.RawMessage, key string) string {
	raw, ok := fields[key]
	if !ok {
		return r.refuse("mapping", "input-invalid")
	}
	var v *string
	if json.Unmarshal(raw, &v) != nil || v == nil {
		return r.refuse("mapping", "input-invalid")
	}
	return *v
}

func (r *renderer) optString(fields map[string]json.RawMessage, key string) *string {
	raw, ok := fields[key]
	if !ok {
		return nil
	}
	if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return nil
	}
	var v *string
	if json.Unmarshal(raw, &v) != nil || v == nil {
		r.refuse("mapping", "input-invalid")
		return nil
	}
	return v
}

func (r *renderer) reqBool(fields map[string]json.RawMessage, key string) bool {
	raw, ok := fields[key]
	if !ok {
		r.refuse("mapping", "input-invalid")
		return false
	}
	var v *bool
	if json.Unmarshal(raw, &v) != nil || v == nil {
		r.refuse("mapping", "input-invalid")
		return false
	}
	return *v
}

func (r *renderer) reqStringSlice(fields map[string]json.RawMessage, key, emptyDetail string) []string {
	raw, ok := fields[key]
	if !ok {
		r.refuse("mapping", emptyDetail)
		return nil
	}
	var items []*string
	if json.Unmarshal(raw, &items) != nil || items == nil || len(items) == 0 {
		r.refuse("mapping", emptyDetail)
		return nil
	}
	out := make([]string, len(items))
	for i, item := range items {
		if item == nil {
			r.refuse("mapping", emptyDetail)
			return nil
		}
		out[i] = *item
	}
	return out
}

func (r *renderer) optObjectRaw(fields map[string]json.RawMessage, key string) (json.RawMessage, bool) {
	raw, ok := fields[key]
	if !ok {
		return nil, false
	}
	trimmed := bytes.TrimSpace(raw)
	if bytes.Equal(trimmed, []byte("null")) {
		return nil, false
	}
	if len(trimmed) == 0 || trimmed[0] != '{' {
		r.refuse("mapping", "input-invalid")
		return nil, false
	}
	return trimmed, true
}

func (r *renderer) checkPredicates(raw json.RawMessage) string {
	var rawRows []json.RawMessage
	if json.Unmarshal(raw, &rawRows) != nil || len(rawRows) == 0 {
		return r.refuse("mapping", "predicate")
	}
	objs := make([]map[string]json.RawMessage, len(rawRows))
	for i, rawRow := range rawRows {
		trimmed := bytes.TrimSpace(rawRow)
		if len(trimmed) == 0 || trimmed[0] != '{' {
			return r.refuse("mapping", "predicate")
		}
		var obj map[string]json.RawMessage
		if json.Unmarshal(trimmed, &obj) != nil || obj == nil {
			return r.refuse("mapping", "predicate")
		}
		objs[i] = obj
	}
	rendered := make([]string, len(objs))
	for i, obj := range objs {
		var col *string
		if json.Unmarshal(obj["column"], &col) != nil || col == nil {
			return r.refuse("mapping", "identifier")
		}
		quotedCol := r.quote(*col)
		if r.err != nil {
			return ""
		}
		var op *string
		if json.Unmarshal(obj["op"], &op) != nil || op == nil {
			return r.refuse("mapping", "predicate")
		}
		switch *op {
		case "is-null":
			rendered[i] = quotedCol + " IS NULL"
		case "is-not-null":
			rendered[i] = quotedCol + " IS NOT NULL"
		case "eq", "ne":
			rawVal, hasVal := obj["value"]
			if !hasVal || bytes.Equal(bytes.TrimSpace(rawVal), []byte("null")) {
				rendered[i] = quotedCol + " IS NOT NULL"
				continue
			}
			valTrimmed := bytes.TrimSpace(rawVal)
			if len(valTrimmed) == 0 || valTrimmed[0] != '{' {
				return r.refuse("mapping", "literal")
			}
			var lit literal
			if json.Unmarshal(valTrimmed, &lit) != nil {
				return r.refuse("mapping", "literal")
			}
			operator := " = "
			if *op == "ne" {
				operator = " <> "
			}
			rendered[i] = quotedCol + operator + fmt.Sprint(r.renderLiteral(&lit))
			if r.err != nil {
				return ""
			}
		default:
			return r.refuse("mapping", "predicate")
		}
	}
	return strings.Join(rendered, " AND ")
}

func (r *renderer) renderStatement(rawItem json.RawMessage) renderedStatement {
	trimmed := bytes.TrimSpace(rawItem)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		r.refuse("mapping", "input-invalid")
		return renderedStatement{}
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(trimmed, &fields) != nil || fields == nil {
		r.refuse("mapping", "input-invalid")
		return renderedStatement{}
	}
	var op *string
	if json.Unmarshal(fields["op"], &op) != nil || op == nil {
		r.refuse("mapping", "input-invalid")
		return renderedStatement{}
	}
	switch *op {
	case "create-extension":
		ext := r.quoteAs(r.reqString(fields, "name"), "extension-name")
		return renderedStatement{Forward: "CREATE EXTENSION IF NOT EXISTS " + ext + ";"}

	case "create-sequence":
		seq := r.quoteAs(r.reqString(fields, "name"), "sequence-name")
		return renderedStatement{Forward: "CREATE SEQUENCE " + seq + ";"}

	case "drop-sequence":
		seq := r.quoteAs(r.reqString(fields, "name"), "sequence-name")
		return renderedStatement{Forward: "DROP SEQUENCE " + seq + ";"}

	case "sequence-owner":
		seq := r.quoteAs(r.reqString(fields, "name"), "sequence-name")
		tbl := r.quote(r.reqString(fields, "table"))
		col := r.quote(r.reqString(fields, "column"))
		return renderedStatement{
			Forward: fmt.Sprintf("ALTER SEQUENCE %s OWNED BY %s.%s;", seq, tbl, col),
			Inverse: strPtr(fmt.Sprintf("ALTER SEQUENCE %s OWNED BY NONE;", seq)),
		}

	case "drop-table":
		tbl := r.quote(r.reqString(fields, "table"))
		return renderedStatement{Forward: "DROP TABLE " + tbl + ";"}

	case "rename-relation":
		family := r.reqString(fields, "family")
		if r.err != nil {
			return renderedStatement{}
		}
		switch family {
		case "TABLE", "INDEX", "SEQUENCE":
		default:
			r.refuse("mapping", "rename-family")
			return renderedStatement{}
		}
		from := r.quote(r.reqString(fields, "from"))
		to := r.quote(r.reqString(fields, "to"))
		return renderedStatement{
			Forward: fmt.Sprintf("ALTER %s %s RENAME TO %s;", family, from, to),
			Inverse: strPtr(fmt.Sprintf("ALTER %s %s RENAME TO %s;", family, to, from)),
		}

	case "rename-member":
		tbl := r.quote(r.reqString(fields, "table"))
		family := r.reqString(fields, "family")
		if r.err != nil {
			return renderedStatement{}
		}
		switch family {
		case "COLUMN", "CONSTRAINT":
		default:
			r.refuse("mapping", "rename-family")
			return renderedStatement{}
		}
		from := r.quote(r.reqString(fields, "from"))
		to := r.quote(r.reqString(fields, "to"))
		return renderedStatement{
			Forward: fmt.Sprintf("ALTER TABLE %s RENAME %s %s TO %s;", tbl, family, from, to),
			Inverse: strPtr(fmt.Sprintf("ALTER TABLE %s RENAME %s %s TO %s;", tbl, family, to, from)),
		}

	case "drop-index":
		idx := r.quoteAs(r.reqString(fields, "name"), "index-name")
		return renderedStatement{Forward: "DROP INDEX " + idx + ";"}

	case "create-index":
		tableName := r.name(r.reqString(fields, "table"), "identifier")
		explicitName := r.optString(fields, "name")
		unique := r.reqBool(fields, "unique")
		columns := r.reqStringSlice(fields, "columns", "input-invalid")
		if r.err != nil {
			return renderedStatement{}
		}
		quotedCols := r.quoteColumns(columns)
		var idxName string
		if explicitName != nil {
			idxName = r.name(*explicitName, "index-name")
		} else {
			idxName = r.indexName(tableName, index{Columns: columns, Unique: unique})
		}
		whereClause := ""
		if rawWhere, ok := fields["where"]; ok && !bytes.Equal(bytes.TrimSpace(rawWhere), []byte("null")) {
			whereClause = " WHERE " + r.checkPredicates(rawWhere)
		}
		uniquePrefix := ""
		if unique {
			uniquePrefix = "UNIQUE "
		}
		quotedIdx := `"` + idxName + `"`
		return renderedStatement{
			Forward: fmt.Sprintf(`CREATE %sINDEX %s ON "%s" (%s)%s;`, uniquePrefix, quotedIdx, tableName, quotedCols, whereClause),
			Inverse: strPtr("DROP INDEX " + quotedIdx + ";"),
		}

	case "drop-constraint":
		tbl := r.quote(r.reqString(fields, "table"))
		constraint := r.quote(r.reqString(fields, "name"))
		return renderedStatement{Forward: fmt.Sprintf("ALTER TABLE %s DROP CONSTRAINT %s;", tbl, constraint)}

	case "add-foreign-key":
		tableName := r.name(r.reqString(fields, "table"), "identifier")
		explicitName := r.optString(fields, "name")
		columnName := r.name(r.reqString(fields, "column"), "identifier")
		targetTable := r.quote(r.reqString(fields, "targetTable"))
		targetColumnRaw := r.reqString(fields, "targetColumn")
		if r.err != nil {
			return renderedStatement{}
		}
		if targetColumnRaw == "" {
			r.refuse("mapping", "referenced-key-absent")
			return renderedStatement{}
		}
		targetColumn := r.quote(targetColumnRaw)
		onDelete := r.reqString(fields, "onDelete")
		if r.err != nil {
			return renderedStatement{}
		}
		switch onDelete {
		case "CASCADE", "RESTRICT", "SET NULL", "NO ACTION", "SET DEFAULT":
		default:
			r.refuse("mapping", "delete-action")
			return renderedStatement{}
		}
		var fkName string
		if explicitName != nil {
			fkName = r.name(*explicitName, "foreign-key-name")
		} else {
			fkName = r.name("fk_"+tableName+"_"+columnName, "foreign-key-name")
		}
		quotedTable := `"` + tableName + `"`
		quotedFk := `"` + fkName + `"`
		return renderedStatement{
			Forward: fmt.Sprintf(`ALTER TABLE %s ADD CONSTRAINT %s FOREIGN KEY ("%s") REFERENCES %s(%s) ON DELETE %s;`,
				quotedTable, quotedFk, columnName, targetTable, targetColumn, onDelete),
			Inverse: strPtr(fmt.Sprintf("ALTER TABLE %s DROP CONSTRAINT %s;", quotedTable, quotedFk)),
		}

	case "add-primary-key":
		tbl := r.quote(r.reqString(fields, "table"))
		pk := r.quoteAs(r.reqString(fields, "name"), "primary-key-name")
		columns := r.reqStringSlice(fields, "columns", "input-invalid")
		if r.err != nil {
			return renderedStatement{}
		}
		quotedCols := r.quoteColumns(columns)
		return renderedStatement{
			Forward: fmt.Sprintf("ALTER TABLE %s ADD CONSTRAINT %s PRIMARY KEY (%s);", tbl, pk, quotedCols),
			Inverse: strPtr(fmt.Sprintf("ALTER TABLE %s DROP CONSTRAINT %s;", tbl, pk)),
		}

	case "add-check":
		tbl := r.quote(r.reqString(fields, "table"))
		checkName := r.quoteAs(r.reqString(fields, "name"), "check-name")
		if r.err != nil {
			return renderedStatement{}
		}
		rawPreds, ok := fields["predicates"]
		if !ok {
			r.refuse("mapping", "predicate")
			return renderedStatement{}
		}
		rendered := r.checkPredicates(rawPreds)
		return renderedStatement{
			Forward: fmt.Sprintf("ALTER TABLE %s ADD CONSTRAINT %s CHECK (%s);", tbl, checkName, rendered),
			Inverse: strPtr(fmt.Sprintf("ALTER TABLE %s DROP CONSTRAINT %s;", tbl, checkName)),
		}

	case "add-enum-check":
		tableName := r.name(r.reqString(fields, "table"), "identifier")
		explicitName := r.optString(fields, "name")
		columnName := r.name(r.reqString(fields, "column"), "identifier")
		members := r.reqStringSlice(fields, "members", "enum-members")
		if r.err != nil {
			return renderedStatement{}
		}
		var checkName string
		if explicitName != nil {
			checkName = r.name(*explicitName, "check-name")
		} else {
			checkName = r.name("chk_"+tableName+"_"+columnName, "check-name")
		}
		values := make([]string, len(members))
		for i, member := range members {
			values[i] = quoteText(member)
		}
		quotedTable := `"` + tableName + `"`
		quotedCheck := `"` + checkName + `"`
		return renderedStatement{
			Forward: fmt.Sprintf(`ALTER TABLE %s ADD CONSTRAINT %s CHECK ("%s" IN (%s));`,
				quotedTable, quotedCheck, columnName, strings.Join(values, ", ")),
			Inverse: strPtr(fmt.Sprintf("ALTER TABLE %s DROP CONSTRAINT %s;", quotedTable, quotedCheck)),
		}

	case "create-policy":
		tbl := r.quote(r.reqString(fields, "table"))
		policy := r.quoteAs(r.reqString(fields, "name"), "policy-name")
		col := r.quote(r.reqString(fields, "column"))
		sessionVar := r.checkSessionVariable(r.reqString(fields, "sessionVariable"))
		castType := r.nonEmptyStorageType(r.reqString(fields, "castType"))
		return renderedStatement{
			Forward: fmt.Sprintf("CREATE POLICY %s ON %s USING (%s = current_setting('%s')::%s);",
				policy, tbl, col, sessionVar, castType),
			Inverse: strPtr(fmt.Sprintf("DROP POLICY %s ON %s;", policy, tbl)),
		}

	case "drop-policy":
		tbl := r.quote(r.reqString(fields, "table"))
		policy := r.quoteAs(r.reqString(fields, "name"), "policy-name")
		return renderedStatement{Forward: fmt.Sprintf("DROP POLICY %s ON %s;", policy, tbl)}

	case "row-security":
		tbl := r.quote(r.reqString(fields, "table"))
		forwardAction := r.reqString(fields, "forward")
		reverseAction := r.reqString(fields, "reverse")
		if r.err != nil {
			return renderedStatement{}
		}
		validAction := func(action string) bool {
			switch action {
			case "ENABLE", "DISABLE", "FORCE", "NO FORCE":
				return true
			default:
				return false
			}
		}
		if !validAction(forwardAction) || !validAction(reverseAction) {
			r.refuse("mapping", "row-security-action")
			return renderedStatement{}
		}
		return renderedStatement{
			Forward: fmt.Sprintf("ALTER TABLE %s %s ROW LEVEL SECURITY;", tbl, forwardAction),
			Inverse: strPtr(fmt.Sprintf("ALTER TABLE %s %s ROW LEVEL SECURITY;", tbl, reverseAction)),
		}

	case "add-column":
		tableName := r.name(r.reqString(fields, "table"), "identifier")
		columnName := r.name(r.reqString(fields, "column"), "identifier")
		storageType := r.nonEmptyStorageType(r.reqString(fields, "storageType"))
		generated := r.optString(fields, "generated")
		defRaw, hasDef := r.optObjectRaw(fields, "default")
		nullable := r.reqBool(fields, "nullable")
		if r.err != nil {
			return renderedStatement{}
		}
		sql := fmt.Sprintf(`ALTER TABLE "%s" ADD COLUMN "%s" %s`, tableName, columnName, storageType)
		gen := ""
		if generated != nil {
			gen = *generated
		}
		switch gen {
		case "identity":
			sql += " GENERATED ALWAYS AS IDENTITY"
		case "computed":
			r.refuse("render", "computed-column")
			return renderedStatement{}
		case "sequence":
			sql += " DEFAULT " + r.sequenceDefault(tableName, columnName)
		case "":
			if hasDef {
				var def defaultValue
				if json.Unmarshal(defRaw, &def) != nil {
					r.refuse("mapping", "default-kind")
					return renderedStatement{}
				}
				sql += " DEFAULT " + fmt.Sprint(r.renderDefault(&def, tableName))
			}
		default:
			r.refuse("mapping", "generated-kind")
			return renderedStatement{}
		}
		if !nullable {
			sql += " NOT NULL"
		}
		return renderedStatement{Forward: sql + ";"}

	case "drop-column":
		tbl := r.quote(r.reqString(fields, "table"))
		col := r.quote(r.reqString(fields, "column"))
		return renderedStatement{Forward: fmt.Sprintf("ALTER TABLE %s DROP COLUMN %s;", tbl, col)}

	case "backfill-column":
		tableName := r.name(r.reqString(fields, "table"), "identifier")
		columnName := r.name(r.reqString(fields, "column"), "identifier")
		defRaw, hasDef := r.optObjectRaw(fields, "default")
		litRaw, hasLit := r.optObjectRaw(fields, "literal")
		storageType := r.optString(fields, "storageType")
		if r.err != nil {
			return renderedStatement{}
		}
		if hasDef && hasLit {
			r.refuse("mapping", "input-invalid")
			return renderedStatement{}
		}
		var rendered string
		if hasDef {
			var def defaultValue
			if json.Unmarshal(defRaw, &def) != nil {
				r.refuse("mapping", "default-kind")
				return renderedStatement{}
			}
			rendered = fmt.Sprint(r.renderDefault(&def, tableName))
		} else if hasLit {
			var lit literal
			if json.Unmarshal(litRaw, &lit) != nil {
				r.refuse("mapping", "literal")
				return renderedStatement{}
			}
			rendered = fmt.Sprint(r.renderLiteral(&lit))
		} else if storageType != nil {
			rendered = r.backfillZeroLiteral(*storageType)
		} else {
			r.refuse("mapping", "input-invalid")
			return renderedStatement{}
		}
		return renderedStatement{
			Forward: fmt.Sprintf(`UPDATE "%s" SET "%s" = %s WHERE "%s" IS NULL;`, tableName, columnName, rendered, columnName),
		}

	case "alter-column-type":
		tbl := r.quote(r.reqString(fields, "table"))
		col := r.quote(r.reqString(fields, "column"))
		storageType := r.nonEmptyStorageType(r.reqString(fields, "storageType"))
		return renderedStatement{Forward: fmt.Sprintf("ALTER TABLE %s ALTER COLUMN %s TYPE %s;", tbl, col, storageType)}

	case "alter-column-default":
		tableName := r.name(r.reqString(fields, "table"), "identifier")
		col := r.quote(r.reqString(fields, "column"))
		defRaw, hasDef := r.optObjectRaw(fields, "default")
		if r.err != nil {
			return renderedStatement{}
		}
		action := "DROP DEFAULT"
		if hasDef {
			var def defaultValue
			if json.Unmarshal(defRaw, &def) != nil {
				r.refuse("mapping", "default-kind")
				return renderedStatement{}
			}
			action = "SET DEFAULT " + fmt.Sprint(r.renderDefault(&def, tableName))
		}
		return renderedStatement{Forward: fmt.Sprintf(`ALTER TABLE "%s" ALTER COLUMN %s %s;`, tableName, col, action)}

	case "alter-column-nullable":
		tbl := r.quote(r.reqString(fields, "table"))
		col := r.quote(r.reqString(fields, "column"))
		nullable := r.reqBool(fields, "nullable")
		if r.err != nil {
			return renderedStatement{}
		}
		prefix := fmt.Sprintf("ALTER TABLE %s ALTER COLUMN %s", tbl, col)
		if nullable {
			return renderedStatement{
				Forward: prefix + " DROP NOT NULL;",
				Inverse: strPtr(prefix + " SET NOT NULL;"),
			}
		}
		return renderedStatement{
			Forward: prefix + " SET NOT NULL;",
			Inverse: strPtr(prefix + " DROP NOT NULL;"),
		}

	case "create-table":
		profRaw, hasProf := r.optObjectRaw(fields, "profile")
		tblRaw, hasTbl := r.optObjectRaw(fields, "table")
		if r.err != nil || !hasProf || !hasTbl {
			r.refuse("mapping", "input-invalid")
			return renderedStatement{}
		}
		var p profile
		var t table
		if json.Unmarshal(profRaw, &p) != nil || json.Unmarshal(tblRaw, &t) != nil {
			r.refuse("mapping", "input-invalid")
			return renderedStatement{}
		}
		return renderedStatement{Forward: r.createTable(p, t)}

	case "create-join":
		joinRaw, hasJoin := r.optObjectRaw(fields, "join")
		if r.err != nil || !hasJoin {
			r.refuse("mapping", "input-invalid")
			return renderedStatement{}
		}
		var j joinTable
		if json.Unmarshal(joinRaw, &j) != nil {
			r.refuse("mapping", "input-invalid")
			return renderedStatement{}
		}
		return renderedStatement{Forward: r.createJoin(j)}

	default:
		r.refuse("mapping", "statement-unsupported")
		return renderedStatement{}
	}
}

func (r *renderer) renderStatements(data json.RawMessage) map[string]any {
	var fields map[string]json.RawMessage
	if json.Unmarshal(data, &fields) != nil || len(fields) != 1 {
		r.refuse("mapping", "input-invalid")
		return nil
	}
	raw, ok := fields["statements"]
	if !ok {
		r.refuse("mapping", "input-invalid")
		return nil
	}
	var items []json.RawMessage
	if json.Unmarshal(raw, &items) != nil || items == nil || len(items) > 512*256 {
		r.refuse("mapping", "input-invalid")
		return nil
	}
	out := make([]renderedStatement, len(items))
	for i, item := range items {
		out[i] = r.renderStatement(item)
		if r.err != nil {
			return nil
		}
	}
	return map[string]any{"statements": out}
}

// PostgreSQL annotates sequence defaults with regclass casts. Only strip
// casts in the supported nextval form, preserving the quoted name verbatim.
var sequenceDefaultPattern = regexp.MustCompile(`^nextval\(('(?:[^']|'')*')(?:::regclass)?\)(?:::regclass)?$`)

func (r *renderer) normalizeDefaults(data json.RawMessage) map[string]any {
	var fields map[string]json.RawMessage
	if json.Unmarshal(data, &fields) != nil || len(fields) != 1 {
		r.refuse("mapping", "input-invalid")
		return nil
	}
	raw, ok := fields["expressions"]
	if !ok {
		r.refuse("mapping", "input-invalid")
		return nil
	}
	var items []*string
	if json.Unmarshal(raw, &items) != nil || items == nil || len(items) > 512*256 {
		r.refuse("mapping", "input-invalid")
		return nil
	}
	expressions := make([]string, len(items))
	for i, item := range items {
		if item == nil {
			r.refuse("mapping", "input-invalid")
			return nil
		}
		expressions[i] = sequenceDefaultPattern.ReplaceAllString(strings.TrimSpace(*item), "nextval($1)")
	}
	return map[string]any{"expressions": expressions}
}
