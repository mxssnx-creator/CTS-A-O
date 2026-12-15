"use client";
import * as React from "react";
import {DEFAULT_BLOCK_POLICY,blockRequired,checkBlockPolicy,type BlockPolicy} from "./blocks.ts";
/** Settings only: enabling a policy never enables exchange trading. */
export function BlockPolicyFields({value,onChange,label="Disjoint Last-N blocks"}:{value?:BlockPolicy;onChange:(v:BlockPolicy|undefined)=>void;label?:string}){
 const p=value??DEFAULT_BLOCK_POLICY;
 const count = (name: "long" | "short" | "minimal", title: string) => <label style={{display:"grid",gap:4}}>
   {title} closes
   <input key={`${name}:${p[name]}`} aria-label={`${label} ${title}`} type="number" min={0} step={1}
     defaultValue={p[name]} onBlur={e => {
       const input = e.currentTarget;
       const next = { ...p, [name]: input.valueAsNumber };
       try { checkBlockPolicy(next); } catch { input.value = String(p[name]); return; }
       onChange(next);
     }} />
 </label>;
 const sign=(name:"shortPolarity"|"minimalPolarity")=><label style={{display:"grid",gap:4}}>{name==="shortPolarity"?"Short":"Last"} condition<select aria-label={label+" "+name} value={p[name]} onChange={e=>onChange({...p,[name]:e.target.value as "positive"|"negative"})}><option value="positive">Positive</option><option value="negative">Negative</option></select></label>;
 return <fieldset style={{border:"1px solid currentColor",borderRadius:8,padding:12,marginBlock:12}}><legend>{label}</legend><label><input type="checkbox" checked={Boolean(value)} onChange={e=>onChange(e.target.checked?{...DEFAULT_BLOCK_POLICY}:undefined)}/> Use separate consecutive blocks</label>{value&&<><div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(130px,1fr))",gap:12,marginTop:12}}>{count("long","Long")}{count("short","Short")}{count("minimal","Last")}{sign("shortPolarity")}{sign("minimalPolarity")}</div><p style={{fontSize:12,marginTop:10}}>Requires {blockRequired(p)} completed positions in order from oldest to newest. A zero count skips that block.</p></>}</fieldset>;
}
