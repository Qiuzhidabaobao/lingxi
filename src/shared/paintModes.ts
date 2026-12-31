export const blends=['source-over','multiply','screen','overlay','darken','lighten','difference','exclusion','color-dodge','color-burn','hard-light','soft-light','hue','saturation','color','luminosity'] as const
export type Mix=typeof blends[number]
export type Side='center'|'inside'|'outside'
export const blendNames=['正常','正片叠底','滤色','叠加','变暗','变亮','差值','排除','颜色减淡','颜色加深','强光','柔光','色相','饱和度','颜色','明度']
