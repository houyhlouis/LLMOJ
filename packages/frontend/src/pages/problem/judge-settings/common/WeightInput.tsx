import React, { useState } from "react";
import { Input } from "semantic-ui-react";

interface WeightInputProps {
  value: number;
  placeholder: number;
  disabled?: boolean;
  onChange: (points: number) => void;
}

/** A weight from 0 to 100, decimals included; without one, the member takes a share of what the others leave */
const WeightInput: React.FC<WeightInputProps> = props => {
  const [typed, setTyped] = useState("");
  return (
    <Input
      transparent
      icon="percent"
      inputMode="decimal"
      placeholder={props.placeholder}
      disabled={props.disabled}
      // "12." on the way to 12.5 is 12 already, but stays as it was typed
      value={typed !== "" && Number(typed) === props.value ? typed : (props.value ?? "")}
      onChange={(e, { value }) => {
        if (!/^(\d+\.?\d*)?$/.test(value) || Number(value) > 100) return;
        setTyped(value);
        props.onChange(value === "" ? null : Number(value));
      }}
    />
  );
};

export default WeightInput;
